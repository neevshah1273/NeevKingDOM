# NeevKingDOM

A local control room for your Claude CLI: **floors** hold **rooms**, rooms hold **threads**.

- **Room**: one project folder, with its own permissions, model and instructions.
- **Thread**: a conversation with one agent working in that folder.
- **Floor Manager**: give it a goal for the whole floor. It creates any rooms and triggers it needs, assigns work to the Room Managers (two rooms at a time) and checks the results across rooms.
- **Room Manager**: give it a goal. It plans small tasks, runs an agent for each, checks the results, and assigns more if needed (up to 8 tasks a round, 3 rounds).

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

## Steering

You can send a message while something is working:

- **Agent**: it sees your message at its next step. A command already running finishes first.
- **Floor or Room Manager**: waiting tasks are held, running ones finish, then it re-plans with your instructions.
- **Waiting task**: your message is added to its instructions.

**Stop** ends it straight away; you can then send a message to continue.

## Permissions (per room)

| Setting | What agents can do |
|---|---|
| Auto (default) | Work without asking; actions judged risky are blocked |
| File edits only | Edit files; most other commands are blocked |
| Read and plan only | Look, but not change |
| Full access | Anything your Mac account can do, with no checks, including outside the room's folder |

## Search

Type in the box above the thread list to show only threads whose title contains that text, in every room, managers included. Press Escape or × to clear it.

## Good to know

- Agents run only while NeevKingDOM is running and the Mac is awake. To keep it awake: `caffeinate -is node server.js`
- Closing the browser tab does not stop agents. Stopping the server does.
- Every task uses your Claude plan's limits, and tasks running at once use them faster.
- Only this Mac can reach NeevKingDOM. Don't put it behind a public tunnel: it has no login and can run commands.
- History is in `data/`. Rooms without a folder get one in `workspace/`. Deleting in NeevKingDOM never deletes project files.

Tests, using a stand-in CLI: `npm test`
