# Pass

Hand a piece of work from your Claude session to someone else's, and get it back when they're done.

In any session, say "pass this to Sam". Claude picks the files, writes a short note, and puts a draft on a card above your prompt. Nothing goes until you press Send. Sam sees the pass on his card, reads the note, and presses Accept. A new session opens on his Mac with the files and your note. When he's done he presses "Close and send back", Claude writes him a short note, he presses Send back, and the changed files come back to you.

The files go straight from your Mac to his when the networks allow it. When a router blocks that, they go through a public relay run by Iroh's makers, which carries only encrypted bytes it cannot read. Nothing is stored anywhere in between, and there is no account to make.

## Two ways it works

**Plain folders.** Sam gets his own copy of the files in `~/Passes/<name>`. What he sends back lands next to your project in `passes/<name>-returned/`, with his note. Your files are never touched.

**A repo you both have.** If the files are in a git repo and Sam has a clone of it, Pass sends only what his clone does not already have. He works in a new worktree of his own clone, on a branch named `pass/<id>`, with his own `.env` files and `node_modules` linked in, so the work runs on his setup. What he sends back lands on a `pass/<id>` branch in your repo. Your working files, your staging, and your current branch stay exactly as they were. See it with `git diff HEAD...pass/<id>`.

## What never goes in a pass

- `.env` files and key files. Pass leaves them out by their name and never opens them.
- Any file with something that looks like a key in it. Pass leaves it out and tells you the line number, never the value.
- The draft card lists everything left out and why.

## Set up

You need a Mac with Node 24 or newer, git, and the Claude app or Claude Code. In Terminal:

```bash
gh repo clone zachdoxsee/pass ~/pass && ~/pass/install.sh
```

No `gh`? This does the same: `git clone https://github.com/zachdoxsee/pass.git ~/pass && ~/pass/install.sh`

Then open a new Claude session and type `/pass name <your name>`.

To pair with someone, type `/pass pair`. You get a code like `whnu3-p5fad`, good for ten minutes. Tell it to them however you like. They type `/pass join whnu3-p5fad`.

That's it. Say "pass this to Sam" in any session.

To update later: `cd ~/pass && git pull`, then open a new session.

## More than one Claude account on a Mac

If you run several Claude accounts side by side with [Akimbo](https://github.com/zachdoxsee/Akimbo), Pass finds them by itself, whether that's two accounts or four. Your Mac has one Pass name and one set of people. Each account only decides where cards show.

- **Pair from the account where someone's passes should show.** Pair from Work and Sam's passes show in Work only. Type `/pass here sam` in Personal and they show there too. `/pass` lists where each person shows.
- **Pass between your own accounts.** In Personal, say "pass this to Work". The card, Send and Accept work the same, the files never leave your Mac, and the return comes back to Personal.
- **Accept opens the new session in the window where you pressed it.**
- A session started in Terminal with plain `claude` shows every card.

Without Akimbo none of this shows up and nothing changes.

## Commands

| Type | What it does |
| --- | --- |
| `/pass name <you>` | Sets your name, once per Mac |
| `/pass pair` | Gives you a code for someone to join with |
| `/pass join <code>` | Joins someone's code |
| `/pass here <name>` | Shows that person's passes in this Claude account too |
| `/pass` | Lists your passes |
| `/pass open` | Opens the Pass pane beside the chat |
| `/pass send` | Sends the draft made in this project, same as the Send button |
| `/pass accept` | Accepts the pass waiting for you, same as the Accept button |
| `/pass decline`, `/pass discard` | Same as those buttons |

Everything else is a button on the card above the prompt: See note, Discard, Send, Look first, Decline, Accept, Close and send back. The typed commands are there for when no card shows. They work only when you type them yourself, never when Claude or another plugin runs them. With more than one draft or pass waiting, add its id or the person's name: `/pass send sam`.

## What it costs a session

Measured with `claude -p --output-format json`, same prompt, three runs each:

- A session with the plugin: 35 more input tokens than one without (44,502 vs 44,467).
- The first time Claude uses the tool in a session, about 530 more to load it.
- Each tool answer is one line, about 20 to 80 tokens.

Cards are read from one small file only when it changes. No pass content is put into the conversation unless you press Accept.

## What a button press guards, and what it doesn't

The tool Claude can call only makes drafts. Send, Accept, Decline and Send back are buttons. But Pass runs as you, so anything else that runs as you, including a Claude session allowed to run any shell command, could run `plugin/app/cli.ts send` itself. Normal permission questions are what stop that, so don't give a session that is working on someone else's pass blanket permission to run commands.

## How it's built

- `plugin/app/`: the program. `pack.ts` makes the signed package, `net.ts` and `passd.ts` move it over [Iroh](https://iroh.computer) by device ID, `core.ts` has the commands, `repo.ts` the git work.
- `plugin/hooks/`: the Claude plugin. It draws the cards and buttons and runs `app/cli.ts`.
- A small background program (`passd`) receives passes and retries sending when the other Mac is asleep. It starts the first time you send or pair.

## Tests

```bash
cd plugin/app && npm test
```

```bash
claude plugin test plugin
```

```bash
cd plugin/app && node prove/two-setups.ts
```

The last one runs a whole round trip between two separate setups on one Mac, using a small sample project it makes under `/tmp`.
