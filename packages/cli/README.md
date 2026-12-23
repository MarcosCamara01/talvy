# @talvy/cli

Command line for [Talvy](https://www.npmjs.com/package/@talvy/core), which gives AI agents typed and scoped access to the data of an app.

```bash
npx @talvy/cli audit           # score how ready an app is for agents
npx @talvy/cli init --dry-run  # show what it would write from your schema
npx @talvy/cli init
npx @talvy/cli skill install   # teach your coding agent to use Talvy
```

`init` and `audit` only read your code. They never run it or connect to a database.

## init

Reads your Drizzle tables or Prisma models and writes an entity for each one, a runtime, and in Next.js the API and MCP routes. It leaves out columns that look private, such as `passwordHash`, `email` or `costCents`, and prints what it left out and why.

Files that exist stay as they are, unless you pass `--yes`. Review the result before you deploy it. In particular, delete the entities that agents don't need, and check every `scope`.

## audit

```bash
npx @talvy/cli audit --dir apps/shop --fail-under 80   # exits with 1 below 80, for CI
npx @talvy/cli audit --json audit.json --html audit.html
npx -p @talvy/cli -p playwright talvy audit --url https://shop.example
```

It scores exposure of private columns, isolation between owners, the size of what agents read, and discovery. A score from 0 to 100 comes with a list of what to fix first. With `--url` it opens the page in headless Chromium instead of reading code. A full score is not a security review.

## skill

The skill is a set of Markdown files that teach a coding agent how to add Talvy to an app.

```bash
npx @talvy/cli skill install --target claude   # or codex, cursor, agents, or a path
npx @talvy/cli skill print                     # for agents without skill support
npx @talvy/cli skill print references/nextjs.md
```

## benchmark

```bash
npx @talvy/cli benchmark --config talvy.benchmark.mjs --repetitions 5 --out benchmark-results
```

Compares an agent in a browser with the same agent on your MCP server. [`@talvy/benchmark`](https://www.npmjs.com/package/@talvy/benchmark) explains the config.

Needs Node 22.12 or later. `npx @talvy/cli --help` lists every option.
