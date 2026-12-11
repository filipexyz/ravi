# Checks

- `blocks-validate` MUST call `blocks.validate` and support targets `blocks`,
  `message` and `view`.
- `blocks-send` MUST be dry-run by default and MUST require `--execute` before
  `chat.postMessage`.
- `blocks-update` MUST be dry-run by default and MUST require `--execute` before
  `chat.update`.
- Block Kit messages MUST include top-level fallback `text`.
- Local validation MUST reject message payloads with more than 50 blocks.
- Local validation MUST reject `actions` blocks with more than 25 elements.
- Local validation MUST reject `block_id` and `action_id` above 255 characters.
- Socket Mode MUST publish ordinary Block Kit interactions to
  `ravi.inbound.interaction`; reserved credential intake callbacks MUST be
  consumed and scrubbed before generic publication or URL persistence.
- `bun test --preload ./src/test/isolated-runtime-preload.ts src/channels/slack/credential-intake.test.ts src/channels/slack/socket-mode.test.ts`
- Native Slack permission approval MUST use versioned action ids
  `ravi.approval.v1.approve` and `ravi.approval.v1.reject` and MUST NOT
  create a runtime turn from those clicks.
- Interaction events MUST NOT expose `response_url` or Slack tokens.
- Interaction events SHOULD expose `responseUrlId` when Slack provides a
  response URL.
- `responseUrlId` MUST resolve through a local broker and MUST support
  `replace_original` for ephemeral interactive messages.
- Block Kit specs and skill docs MUST keep Canvas as a separate document
  surface.
- A response handle MUST accept only `hooks.slack.com` and one `<workspace>.slack.com`
  host under `/actions/` or `/commands/`, MUST refuse the sixth post before any
  request, and MUST give each post a deadline. Two callers racing for the last
  use MUST NOT both post.
- Socket Mode MUST answer `app_home_opened` with `tab: "home"` by publishing a
  valid `type: "home"` view through `views.publish` for the event's user, and
  MUST ignore `tab: "messages"`.
- The default Home MUST work for an agent with no configuration, MUST show only
  the agent's name and, only when the agent is listed in the org directory,
  its directory description (escaped), and MUST keep every text within Block
  Kit limits and at most 100 blocks.
- The runner MUST NOT publish again a Home whose `private_metadata` fingerprint
  matches the view the user already has.
- A `views.publish` failure MUST be logged with Slack's error and MUST NOT fail
  the envelope or stop the runner.
- Each `views.publish` MUST be bounded by a timeout that aborts the request,
  so an unanswered publish settles its envelope and never blocks the drain.
- The operations panel MUST be published only to the installation owner
  (platform identity of this instance resolving to an allowed contact tagged
  `permission-owner`); anyone else, a blocked owner-tagged contact, an
  unresolved identity or a lookup error MUST get the default Home.
- The panel MUST be denied to an event from another workspace, to a legacy
  identity with no instance and when the bot's workspace is unknown.
- A user who held the panel and is no longer the owner MUST get the default
  Home on the next refresh tick; a burst from one user MUST cost at most two
  publishes.
- The panel's queue MUST count only resumable saved refusals: a claimed
  (`assigned`) request is neither waiting nor part of the queue age alert
  (`src/ops/health-snapshot-queue.test.ts`).
- The panel's queue and threads MUST leave out the reserved human bridge
  namespace, and its threads MUST be those of this account and instance only.
- A failed reading MUST show a fixed reason, never a path or a raw message.
- A section of the panel that could not be measured MUST say so and MUST NOT
  render as empty or zero.
- The runner MUST republish the operations panel on a timer (default 60 s)
  for every Slack user of the instance that is the installation owner, and
  for nobody else, without needing `app_home_opened`, on both transports: the
  Hub gateway (`hub_gateway_v1`) arms the timer when it starts and disarms it
  when it stops, with no Slack event ("arms the owner Home refresh on the Hub
  gateway transport").
- When the gateway answers `Unsupported Slack method` to `views.publish`, the
  runner MUST stop the Home refresh for that gateway run with one warning, MUST
  NOT call the method again on the next interval or on a manual open, and the
  event polling MUST keep going ("stops the Home refresh once, without
  retrying, when the gateway does not accept views.publish"). The refusal
  belongs to the run that made the call: a refusal answered after that run
  stopped MUST NOT switch off the next run ("ignores a views.publish refusal
  that arrives after its gateway run ended"). Not part of this contract: a
  Home on a gateway that does not support the method.
- A thread MUST appear in the panel by its thread session name (or request id),
  never by its initial prompt, not even a one-line prompt ("lists the owner's
  open threads of this app only, by session name and never by prompt").
- A `ravi_home_refresh` tap on a Home view MUST republish the Home for the
  tapping user (owner check again) and MUST NOT start a turn.
- `bun test --preload ./src/test/isolated-runtime-preload.ts src/ops/ src/channels/slack/ops-home.test.ts src/channels/slack/ops-home-refresher.test.ts`
- `bun test --preload ./src/test/isolated-runtime-preload.ts src/channels/slack/app-home.test.ts src/channels/slack/client.test.ts`
- `bun test --preload ./src/test/isolated-runtime-preload.ts src/channels/slack/socket-mode.test.ts -t "Slack App Home"`
