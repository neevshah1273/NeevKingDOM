# NeevKingDOM

A local control room for your Claude CLI: **floors** hold **rooms**, rooms hold **threads**.

- **Room**: one project folder, with its own permissions, model and instructions.
- **Thread**: a conversation with one agent working in that folder.
- **Floor Manager**: give it a goal for the whole floor. It creates any rooms and triggers it needs, assigns work to the Room Managers (two rooms at a time) and checks the results across rooms.
- **Room Manager**: give it a goal. It plans small tasks, runs an agent for each, checks the results, and assigns more if needed (up to 8 tasks a round, 3 rounds).
- **Purpose threads**: each task names a purpose, such as UI, Server, Tests or Docs. A room keeps one task thread per purpose, at most 9, and a later task with the same purpose (ignoring case) goes back to that thread, which picks up its conversation where it left off. Tasks sharing a thread run one after the other. Past 9, new work goes to the closest existing purpose (shared words) or the least recently used one, with a note on the manager's thread. Older task threads without a purpose stay as they are and are not reused.

## Start

    node server.js

Then open http://localhost:4747. Needs Node 16+ and a signed-in Claude CLI; nothing to `npm install`.

NeevKingDOM looks for `claude` on your PATH, then in the usual install folders, then uses the copy inside the Claude desktop app. Set `CLAUDE_BIN` to choose one yourself.

## Triggers

Any manager can start by itself. Open it and choose **Add trigger**:

- **At a set time**: every day, weekdays, weekends or one weekday.
- **Repeatedly**: from every 15 minutes to every 24 hours.
- **When another manager finishes**: runs only if it succeeded, and receives its summary. Loops are refused.

If the manager is busy, the run waits for it. Triggers need the Mac awake and NeevKingDOM running; a missed run starts once when it is back, up to 12 hours late.

## New threads from managers and agents

Ask a Room Manager or an agent for threads (for example "make a thread for bug reports") and it creates them in its own room, never in another one. A thread can start straight away with its first message, or wait for you.

- **Room Manager**: up to 8 for one goal, across all its replies, each noted on the manager's thread.
- **Agent**: it asks NeevKingDOM through a one-off token that works only for its own room and only while that turn runs. The agent sends the token as its only proof (`POST /api/agent/threads` with an `X-Kiroom-Token` header); this is the only route the token works on, and it is refused on every other one.

Limits, so threads cannot multiply on their own:

- **No chains**: a thread made by an agent or a Room Manager never gets a token, so it cannot make more threads. (A Room Manager's tasks do get one, so each task can make up to 8 threads, which themselves get none.)
- **8 per run**: one run of a thread (its first message plus any steering or follow-up messages that arrive while it works) can create at most 8 threads, across all its turns.
- **4 at once**: at most 4 threads made by agents or managers run at the same time across the whole app. The rest show as Waiting and start in order as others finish; you can add instructions, Stop or delete them while they wait.
- **No duplicates**: a Room Manager that lists the same thread again, in a later round or a later goal, does not create it twice (titles match ignoring case and spaces); it notes what it skipped.

Threads are always saved by NeevKingDOM itself; agents never write `data/`.

## Steering

You can send a message while something is working:

- **Agent**: it sees your message at its next step. A command already running finishes first.
- **Floor or Room Manager**: waiting tasks are held, running ones finish, then it re-plans with your instructions.
- **Waiting task**: your message is added to its instructions.

**Stop** ends it straight away; you can then send a message to continue.

## Permissions (per room)

| Setting | What agents can do |
|---|---|
| Auto | Work without asking; actions judged risky are blocked |
| File edits only | Edit files; most other commands are blocked |
| Read and plan only | Look, but not change |
| Full access | Anything your Mac account can do, with no checks, including outside the room's folder |

**Default for new rooms.** On your first visit NeevKingDOM asks for a default, with Auto already chosen. Closing that screen keeps Auto, and it is not shown again. To change the default later, choose **Permissions** on the home page. New rooms start with the default, including rooms Floor Managers create; you can still pick another level for each room in its settings. Tick **Also apply to all existing rooms** to set every room to the default too. Otherwise existing rooms keep their own level.

**Full access is off** unless you start NeevKingDOM with it allowed:

    KIROOM_ALLOW_FULL_ACCESS=1 node server.js

While it is off, Full access is not offered on the page and the server refuses it for the default, for new rooms, for room settings and for rooms Floor Managers make. A room or default saved as Full access earlier is shown as Auto and runs as Auto; the saved file is left as it is, so it is Full access again once you allow it, unless you save that room's settings (or the default) in the meantime, which stores what the page shows. The setting is read once when the server starts and is not passed on to agents.

When it is allowed, Full access still asks you to confirm first, both as a default and for a single room, and **Also apply to all existing rooms** never sets it: give Full access to each room on its own. Agents' tokens cannot reach the settings or room routes, but an agent on this Mac can still call those routes without its token, just as the page does, so the confirmation is only a safeguard in the page. Floor Managers cannot choose a level for the rooms they make.

These checks reduce risk, but they are not a sandbox. Agents run as your user account on this Mac, so an agent with shell access can still do whatever your account can do, whatever its room's level says.

## Search

Type in the box above the thread list to show only threads whose title contains that text, in every room, managers included. Press Escape or × to clear it.

To make the sidebar wider or narrower, drag its right edge, or focus that edge (Tab) and use the Left and Right arrow keys (Shift for bigger steps, Home and End for the smallest and largest). Double-click it or press Enter to go back to the default width. The width is remembered in this browser. The handle isn't shown on phones.

## Quote a reply

Select part of a message in a thread (with the mouse, Shift+arrow keys, or by touch on a phone) and press the **Quote** button that appears below it. Add an optional comment and press **Add** (Enter), or Escape to cancel. The text goes into the message box as a `> ` quote, followed by your comment, after anything already typed. You can add several quotes before sending. Only message text can be quoted, not headers or buttons.

## Needs attention

The box at the top lists every thread and manager that is waiting on you, with its floor, room and the reason. Click one to open it. Each shows once, with its most important reason:

1. **Blocked by permissions**: the room's permissions refused a tool. Clears after its next run that isn't blocked.
2. **Failed**: its last run ended in an error.
3. **Stopped with work left**: it was stopped, or a manager that didn't finish still has waiting, stopped or skipped work.
4. **Waiting for your input**: a thread made by a manager or agent to wait for you, which hasn't run yet.

Anything working right now is left out, and so are tasks, because their manager speaks for them. An item stays until the problem is gone, even after you open it. When nothing needs you, the home page says **All clear**.

## Reports

Click **Report** at the top of a room, a thread, a Room Manager or a Floor Manager for a short briefing in plain words:

- **What it was asked**: the first and the latest goal or message.
- **What's done**: tasks, direct threads and room assignments counted by outcome, with any failures named and the manager's latest summary.
- **What's running or stuck**: what is working now, waiting, or was stopped before finishing.
- **What needs you**: the same reasons as Needs attention.
- **Cost**: what it has cost so far. A room adds up its manager, tasks and direct threads; a floor adds up its Floor Manager and all its rooms.

A Room Manager's report covers its room, and a Floor Manager's covers its floor. Reports are put together from what NeevKingDOM has already saved, without asking Claude, so they are free, instant, and never change a thread. They are also at `GET /api/report/<floor|room|thread>/<id>`, which needs the `X-Kiroom: 1` header.

## Use it from your phone

Remote access lets a phone, tablet or another computer use NeevKingDOM. It is **off by default**: until you turn it on, only this Mac can reach it.

**Warning:** anyone with a pairing link, or a paired device, can control agents that run commands on this Mac. **Never port-forward NeevKingDOM, and never expose it to the public internet or a public tunnel** (ngrok, Cloudflare Tunnel and the like).

On the same Wi-Fi:

1. On the Mac, click **Remote access** on the home page, tick **Turn on remote access**, pick the address marked **LAN**, keep or change the port, and click **Save**.
2. Restart NeevKingDOM. Remote settings take effect the next time it starts.
3. In Remote access, click **Pair a device**. Open the link on the phone, or scan the QR code with its camera, give the device a name and tap **Pair**. The link is shown only once.

Away from home, use [Tailscale](https://tailscale.com), a private network between your own devices. You set it up yourself:

1. Install Tailscale on the Mac and on the phone, and sign in on both with the same account.
2. In Remote access, pick the address marked **Tailscale** (it starts with `100.`, like `100.x.y.z`) and click **Save**.
3. Restart NeevKingDOM, then pair as above, with the phone on Tailscale.

Plain HTTP on a LAN is not encrypted: others on the same Wi-Fi could read the traffic. Tailscale encrypts the connection between your devices.

Paired devices are listed in Remote access with when they paired and were last seen. **Revoke** signs one out at once. **Pair a device** makes a new link that replaces the old one; **Regenerate secret** also signs out every paired device. Remote settings, pairing links and revoking other devices can only be changed on the Mac: a paired device sees them read-only and can only sign itself out. Setting Full access from another device asks you to confirm first, and is still possible only when NeevKingDOM was started with `KIROOM_ALLOW_FULL_ACCESS=1`.

On a phone, the page puts Needs attention at the top, hides the thread list behind **Threads** (search included), and keeps the message box and **Send** at the bottom.

## Good to know

- Agents run only while NeevKingDOM is running and the Mac is awake. To keep it awake: `caffeinate -is node server.js`
- Closing the browser tab does not stop agents. Stopping the server does.
- Every task uses your Claude plan's limits, and tasks running at once use them faster.
- Only this Mac can reach NeevKingDOM unless you turn on remote access, and then only paired devices on your LAN or Tailscale (see [Use it from your phone](#use-it-from-your-phone)). Never put it behind port forwarding or a public tunnel: it can run commands on this Mac.
- History is in `data/`. Rooms without a folder get one in `workspace/`. Deleting in NeevKingDOM never deletes project files.

## Tests

Tests use a stand-in CLI, so they cost nothing. Each module has its own spec file in `test/`, named `<module>.spec.js` (for example `engine.spec.js` for `engine.js`). Each one starts its own servers on free ports with temporary folders, and cleans them up when it's done.

- `npm test` runs every spec, one after another, prints a summary, and fails if any spec fails.
- `node test/engine.spec.js` runs just one.

When you change a module, add or update its spec in the same change. Agents are told the same: Room Managers and every agent are asked to add or update the matching spec file (or the project's own test convention, if it has one), and work isn't done until the project's tests pass.
