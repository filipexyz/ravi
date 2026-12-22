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
  Home does not update and the runner MUST NOT change behaviour: the timer
  stays armed, the next interval and a manual open still call the method, the
  event polling keeps going, and the warning appears at most once per run
  ("keeps publishing the Home and polling when the gateway refuses
  views.publish, warning once per run"); a refusal answered after a restart
  MUST leave the next run publishing ("a views.publish refusal answered after
  a restart leaves the next run publishing"). Not part of this contract: a
  Home on a gateway that does not support the method.
- A thread MUST appear in the panel by the first non-empty line of its recorded
  request, whatever ends it (CRLF, LF, CR, VT, FF, NEL, LS, PS, zero-width
  space), without the brief's capital label and cut to 60, and by its session
  name when it has no line at all, in both tabs ("titles each thread by its
  first line in both tabs, whatever separator ends it"; "lists the
  owner's open threads of this app only, by the title of their request";
  "names threads by their request's title"; "titles a thread by its request,
  without the brief's capital label, cut to 60").
- The panel's threads MUST be read in this account and instance before the
  page limit, and the Threads tab count MUST read as a floor (`+`) when the
  read hit the limit ("reads this app's threads before the page limit…"; "caps
  each thread group and counts the rest…"). A section MUST NOT cut a line or a
  link ("never cuts a line or a link of a thread group in the middle"). A
  failed or interrupted turn MUST stay in attention when the thread also waits
  ("keeps a failed or interrupted turn in attention…").
- The panel MUST have the layout's tabs in order, the open one `primary`, with
  counts on Decisões and Threads, and MUST take the tabs from the layout as data
  ("shows the five tabs in the layout's order…"; "takes the tabs from the
  layout, as data"). Every tab MUST stay within 100 blocks and 3000 characters
  per text ("renders every tab within Block Kit limits…").
- A tab click MUST be read only on a Home view, for a tab the layout knows and
  named by its own button; any other tab button of the Home is consumed with no
  tab ("recognises a tab click only on a Home view…"), MUST
  be saved only for the owner, and anyone else's click MUST save nothing and get
  the default Home ("saves no tab for anyone but the owner and gives them the
  default Home"); the owner's tab MUST survive the refresh timer and MUST NOT
  start a turn ("switches the owner's panel to the clicked tab…"). The tab store
  MUST refuse an unknown tab or a user id that is not Slack's and read a corrupt
  file as the first tab (`src/ops/owner-home.test.ts`).
- Visão geral MUST show a reading that failed as "indisponível agora", never as
  zero ("Visão geral shows the four cards, and a reading that failed as
  unavailable, never as zero").
- Decisões MUST list only the owner's decisions (`listSlackOwnerHomeDecisions`,
  "reads only that person's decisions…"), open ones oldest first with one button per
  option (recommended `primary`, "offers one button per option, up to the six a
  question holds…") and *Outra resposta…*, *Responder…* for free text, no
  button without a live binding in this app, a task's decision
  pointed to the task, and say so when nothing waits or the read failed (the
  "Decisões …" tests in `src/channels/slack/ops-home.test.ts`; "points a task's
  decision to the task…"). "Suas respostas" MUST list only what the owner
  answered personally through a verified card or an owner message. Exclude
  replies by Ravi without that source ("shows only what the owner answered personally…").
  A decision whose thread is of another Slack account or instance MUST NOT
  appear (open ones only counted), and a decision on a live thread in this app MUST get
  its buttons under either name of the instance, opening the card's form
  ("lists the owner's decisions of this app with their buttons under either
  name of the instance…"; the workspace is narrowed in the read, before every
  limit and count: "narrows to this workspace before the limits…" and "reads
  only that person's decisions…" in
  `src/channels/slack/owner-home-decisions.test.ts`; the open list and its
  counts come from one read, a capped read shown as a floor `N+`: "takes the
  list and its counts from one read…", "counts the open decisions from the
  rows of the same read…", "shows a count from a capped read as a floor
  everywhere it appears"; "leaves out a decision asked where the panel does not
  reach…"; "opens the form when the thread was recorded under the instance's
  other name, and refuses any other instance").
- Agent text on the panel MUST be plain text or escaped mrkdwn on one line: no
  `<!channel>`, `<@U…>` or `<url|…>` an agent wrote reaches Slack as markup
  ("prints agent text as plain text or escaped…").
- A decision button on the Home MUST open the same form as the decision's
  thread, bound to its verified origin, with the permitted option preselected, and record it
  like the card does; for anyone but the owner, an older revision, a decision
  without a live binding or in another instance it MUST open only the notice
  and record nothing ("answering from the owner's Home" in
  `src/channels/slack/decision-answer.test.ts`; "answers a decision click on the
  Home with the card's form check, never a turn").
- Inspect the entire Home view for open, personally answered and withdrawn decisions without lifecycle records. No orphan question, answer, action or count may remain. A task in the same read keeps its question and instructions.
- Lose the ninth origin after selecting open decisions. Require the Home read error without a stale overflow count. Fail a guarded policy read and check for no question, answer or control in the published view. Restore the policy and verify the protected view.
- Check both human and app roots. Test a protected question in the rendered Home and an authenticated tap after detach. Verify the overflow count with eight unavailable entries and no instruction to answer them. Exercise guarded effects and recommendations through the entire form payload in `decision-card-options.real.test.ts`.
- A `ravi_home_refresh` tap on a Home view MUST republish the Home for the
  tapping user (owner check again) and MUST NOT start a turn.
- `bun test --preload ./src/test/isolated-runtime-preload.ts src/ops/ src/channels/slack/ops-home.test.ts src/channels/slack/ops-home-refresher.test.ts`
- `bun test --preload ./src/test/isolated-runtime-preload.ts src/channels/slack/app-home.test.ts src/channels/slack/client.test.ts`
- `bun test --preload ./src/test/isolated-runtime-preload.ts src/channels/slack/socket-mode.test.ts -t "Slack App Home"`
- `bun test --preload ./src/test/isolated-runtime-preload.ts src/channels/slack/decision-answer.test.ts src/channels/slack/owner-home-decisions.test.ts`
