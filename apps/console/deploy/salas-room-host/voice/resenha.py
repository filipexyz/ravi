"""One reserved Resenha process per run. Receives only trusted channel calls."""

import asyncio
import time
from datetime import timedelta
from uuid import UUID

from livekit import api


def millis():
    return time.time_ns() // 1_000_000


def canonical(value):
    return str(UUID(value)) == value


class Voice:
    # The Pages checker starts its <=7 s lease BEFORE doing any I/O.
    LEASE = 7000
    DRAIN = 350

    def __init__(self, server, lk, url, key, secret, room_id, left, ended):
        if not canonical(room_id) or server.hub.room:
            raise ValueError("dedicated runner required")
        self.server, self.lk, self.url = server, lk, url
        self.key, self.secret, self.run = key, secret, room_id
        self.left, self.ended = left, ended
        self.seats = {}
        self.opening = set()
        self.retiring = {}
        self.room = self.monitor = self.closing = None
        self.owned = False
        self.started = False
        self.starting = asyncio.Lock()

    def sign(self, identity, role, seconds, mixer=False):
        # A human ticket is for signaling only. No microphone or subscriptions
        # until the Console confirms a fresh lease after signaling.
        grants = api.VideoGrants(
            room_join=True, room=self.run, can_publish=mixer,
            can_subscribe=mixer, can_publish_data=False, can_update_own_metadata=False,
        )
        return (api.AccessToken(self.key, self.secret)
                .with_identity(identity).with_metadata(role)
                .with_grants(grants).with_ttl(timedelta(seconds=seconds)).to_jwt())

    async def roster(self):
        result = await self.lk.room.list_participants(api.ListParticipantsRequest(room=self.run))
        return {p.identity: p for p in result.participants}

    async def open(self):
        if self.started or self.closing or self.server.hub.room:
            raise RuntimeError("unavailable")
        self.started = True
        try:
            await self.resume()
            self.monitor = asyncio.create_task(self.watch())
        except BaseException:
            await self.close()
            raise

    async def exists(self):
        return bool((await self.lk.room.list_rooms(api.ListRoomsRequest(names=[self.run]))).rooms)

    async def resume(self):
        # Resenha stops its mixer on last departure. The Console owns the
        # conversation lifetime. Only a new authorized seat restarts the mixer.
        async with self.starting, asyncio.timeout(10):
            if self.closing:
                raise RuntimeError("closed")
            if self.room and self.room.running:
                return
            s = self.server
            while s.hub.room:
                await asyncio.sleep(.04)
            if self.closing:
                raise RuntimeError("closed")
            if not await self.exists():
                await self.lk.room.create_room(api.CreateRoomRequest(name=self.run, empty_timeout=45))
                self.owned = True
            elif not self.owned or await self.roster():
                raise RuntimeError("room not empty")
            if self.closing:
                raise RuntimeError("closed")
            transport = s.LiveKitTransport(
                url=self.url, token=self.sign(s.BOT_IDENTITY, "mix", 20, True),
                room_name=self.run, params=s.LiveKitParams(
                    audio_in_enabled=True, audio_out_enabled=True, audio_in_user_tracks=False),
            )
            self.room = s.open_room(transport, "livekit", self.run)
            while not (self.room.running and self.room.tap_started and
                       s.BOT_IDENTITY in await self.roster()):
                if self.closing:
                    raise RuntimeError("closed")
                await asyncio.sleep(.05)

    async def close(self):
        if not self.closing:
            self.closing = asyncio.create_task(self.shutdown())
        await asyncio.shield(self.closing)

    async def shutdown(self):
        ok = False
        try:
            if self.monitor and not self.monitor.done():
                self.monitor.cancel()
            for st in self.seats.values():
                st["timer"].cancel()
            self.seats.clear()
            try:
                async with self.starting, asyncio.timeout(4):
                    if self.owned and await self.exists():
                        await self.lk.room.delete_room(api.DeleteRoomRequest(room=self.run))
                    while self.owned and await self.exists():
                        await asyncio.sleep(.04)
            finally:
                async with asyncio.timeout(5):
                    if self.room and self.server.hub.room is self.room:
                        await self.room.action("stop", {})
                        while self.server.hub.room is self.room:
                            await asyncio.sleep(.04)
            ok = True
        finally:
            await self.ended(ok)

    def live(self, key, st):
        if (self.closing or not self.room or not self.room.running or
                self.seats.get(key) is not st or millis() >= st["until"] - self.DRAIN):
            raise RuntimeError("expired")

    def arm(self, key, st, until):
        remaining = until - millis()
        if type(until) is not int or not self.DRAIN < remaining <= self.LEASE:
            raise ValueError("invalid expiry")
        if "timer" in st:
            st["timer"].cancel()
        st["until"] = until
        st["timer"] = asyncio.get_running_loop().call_later(
            (remaining - self.DRAIN) / 1000,
            lambda: asyncio.create_task(self.retire(key, st)))

    def ticket(self, key, seat):
        now = millis()
        if (self.closing or not self.room or not self.room.running or
                seat["runId"] != self.run or not canonical(key) or
                not canonical(seat["participantId"]) or seat["role"] not in ("host", "member") or
                key in self.seats):
            raise ValueError("unavailable")
        ttl = (seat["expiresAt"] - now) // 1000 - 1
        if ttl < 1:
            raise RuntimeError("expired")
        token = self.sign(key, seat["role"], ttl)
        st = dict(sid=None, active=False)
        self.arm(key, st, seat["expiresAt"])
        self.seats[key] = st
        return dict(runId=self.run, participantId=seat["participantId"], url=self.url,
                    mix=self.server.BOT_IDENTITY, connectionId=key,
                    token=token, mode=self.server.hub.settings["mode"])

    async def renew(self, key, until):
        st = self.seats[key]
        self.live(key, st)
        if type(until) is not int or not self.DRAIN < until - millis() <= self.LEASE:
            raise RuntimeError("invalid renewal")
        if not st["active"]:
            # Never extend a ticket that has not arrived. Even a shortened lease
            # gives a conservative lower bound on when the check began.
            if not st["sid"] or until - self.LEASE <= st["seen"]:
                if until < st["until"]:
                    self.arm(key, st, until)
                return
            grant = api.ParticipantPermission(
                can_subscribe=True, can_publish=True, can_publish_data=False,
                can_publish_sources=[api.TrackSource.MICROPHONE], can_update_metadata=False)
            try:
                async with asyncio.timeout(min(1, (st["until"] - millis() - self.DRAIN) / 1000)):
                    p = await self.lk.room.update_participant(api.UpdateParticipantRequest(
                        room=self.run, identity=key, permission=grant))
                self.live(key, st)
                if p.sid != st["sid"] or p.identity != key:
                    raise RuntimeError("session changed")
                st["active"] = True
            except BaseException:
                await self.close()
                raise
        self.arm(key, st, until)

    async def remove(self, key):
        async with asyncio.timeout(2):
            if key in await self.roster():
                await self.lk.room.remove_participant(
                    api.RoomParticipantIdentity(room=self.run, identity=key))
            if key in await self.roster():
                raise RuntimeError("removal unconfirmed")

    async def retire(self, key, st=None):
        # Disconnect may arrive while a new mixer is still starting, or race
        # with the deadline timer. Never acknowledge ahead of the removal.
        self.opening.discard(key)
        if key in self.retiring:
            return await asyncio.shield(self.retiring[key])
        if st is not None and self.seats.get(key) is not st:
            return
        st = self.seats.pop(key, None)
        if not st:
            return
        st["timer"].cancel()

        async def drain():
            try:
                await self.remove(key)
                await self.left(key)
            except Exception:
                await self.close()
            finally:
                self.retiring.pop(key, None)

        task = self.retiring[key] = asyncio.create_task(drain())
        await asyncio.shield(task)

    async def watch(self):
        try:
            while not self.closing:
                await asyncio.sleep(.08)
                if self.starting.locked():
                    continue
                snapshot = dict(self.seats)
                if not self.room.running and not snapshot and not await self.exists():
                    continue
                async with asyncio.timeout(1):
                    present = await self.roster()
                if self.starting.locked():
                    continue
                if not self.room.running or self.server.BOT_IDENTITY not in present:
                    # Empty is allowed. A live human without a mixer is not.
                    if set(present) - {self.server.BOT_IDENTITY}:
                        raise RuntimeError("mixer lost")
                for key, p in present.items():
                    if key == self.server.BOT_IDENTITY:
                        continue
                    if key not in self.seats:
                        # Late signaling after expiry or withdrawal, never grant it.
                        await self.remove(key)
                        continue
                    st = self.seats[key]
                    if not st["sid"]:
                        st.update(sid=p.sid, seen=millis())
                    if st["sid"] != p.sid or millis() >= st["until"] - self.DRAIN:
                        await self.retire(key, st)
                for key, st in snapshot.items():
                    if st["sid"] and key not in present:
                        await self.retire(key, st)
        except Exception:
            await self.close()

    async def call(self, msg):
        if msg["runId"] == self.run and self.closing and msg["command"] == "disconnect":
            return await asyncio.shield(self.closing)
        if msg["runId"] != self.run or self.closing or not self.started:
            raise RuntimeError("unavailable")
        op = msg["command"]
        if op == "ticket":
            key = msg["connection"]
            if (msg["seat"]["expiresAt"] <= millis() or key in self.opening or
                    key in self.retiring or key in self.seats):
                raise RuntimeError("unavailable")
            self.opening.add(key)
            try:
                try:
                    await self.resume()
                except Exception:
                    await self.close()
                    raise
                if key not in self.opening:
                    raise RuntimeError("retired")
                return self.ticket(key, msg["seat"])
            finally:
                self.opening.discard(key)
        if op == "disconnect":
            return await self.retire(msg["connection"])
        if op == "renew":
            return await self.renew(msg["connection"], msg["until"])
        hub = self.server.hub
        if op in ("free", "directed"):
            old = hub.settings
            hub.settings = self.server.clean_settings(old, {"mode": "livre" if op == "free" else "dirigido"})
            if self.room.running:
                await self.room.on_settings_changed(old, hub.settings)
        elif op == "next" and self.room.running and hub.settings["mode"] == "dirigido":
            await self.room.action("next", {})
        else:
            raise ValueError("unsupported command")
