# @talvy/cli

Command line for [Talvy](https://www.npmjs.com/package/@talvy/core), which gives AI agents typed and scoped access to the data of an app.

```bash
npx @talvy/cli audit           # score how ready an app is for agents
npx @talvy/cli init --dry-run  # show what it would write from your schema
npx @talvy/cli init
npx @talvy/cli build --static ./site --out ./dist-site  # generate static discovery, .md, and /talvy/index.json
npx @talvy/cli build --static ./site --out ./dist-site --edge cloudflare|vercel|netlify|both|all  # also emit edge Accept: text/markdown middleware
npx @talvy/cli init --client                           # scaffold zero-backend client-side actions
npx @talvy/cli mcp --static ./dist-site                 # serve a built static site over local stdio MCP
npx @talvy/cli skill install   # teach your coding agent to use Talvy
```

`init` and `audit` only read your code. They never run it or connect to a database.

## init

Reads your Drizzle tables or Prisma models and drafts entities and a runtime. If the app already depends on `talvy`, generated imports use its subpaths and the CLI only suggests missing peers. In Next.js you also get the API and MCP routes, `/.well-known/talvy.json`, a page where people approve what an agent asked for, a starter card, `/llms.txt`, an MCP server card and a browser component. Mount `<TalvyBrowser />` in the layout. Set `browser={false}` or `webMcp={false}` to disable either channel. At the end it lists what is left to do.

- It leaves out columns that look private, such as `passwordHash`, `email` or `costCents`, and prints what it left out and why.
- Tables with an owner column, such as `orgId`, `workspaceId` or `userId`, only show callers their own rows. So do tables that belong to such a table, for example the lines of an order. When no owner is found, the generated scope returns no rows on direct reads and relations until you define a policy.
- Identity, customer, payment, job, audit and sync tables and tables without a single key get no entity.
- Files that exist stay as they are, unless you pass `--yes`.

| Flag | Use |
| --- | --- |
| `--memory` | Default. No migration. A restart loses references and pending approvals |
| `--database` | Generate shared session storage and migration steps. Existing runtimes are skipped, so merge the store change before deploying |
| `--source` | For an app without tables. Writes an entity with sample rows that you replace with calls to your API, and keeps sessions in memory |
| `--static` | For a pure HTML/CSS site with no backend. Generates static Markdown, `/llms.txt`, `/.well-known/talvy.json`, `/talvy/index.json`, and `/talvy/browser.js`. Pass `--headers` and `--edge` (`cloudflare`, `vercel`, `netlify`, `both`, or `all`) for host headers and edge `Accept: text/markdown` negotiation |
| `--client` | For a zero-backend interactive web app or SPA. Writes a typed `defineClientAction` and `registerClientActions` starter file |
| `--no-skill` | Skip installing the project skill and references under `.agents/skills/talvy` |
| `--dry-run` | Prints what it would write |

Read `talvy/entities.ts` before you deploy. `init` finds private columns and owners by their names, and only you know the rest.

## call

```bash
npx @talvy/cli call talvy_query '{"entity":"orders","limit":5}' --url https://app.example.com/api/mcp
```

Use a trusted MCP endpoint. Set `TALVY_TOKEN` for bearer auth or `TALVY_COOKIE` for a session cookie. The command prints JSON and exits with status 1 on a tool error.

## audit

```bash
npx @talvy/cli audit --dir apps/shop --fail-under 80   # exits with 1 below 80, for CI
npx @talvy/cli audit --json audit.json --html audit.html
npx @talvy/cli audit --format markdown
npx -p @talvy/cli -p playwright talvy audit --dir . --url https://shop.example
```

It scores exposure of private columns, isolation between owners, the size of what agents read, and discovery across database apps, static HTML sites, client-action apps, and hybrid projects. A score from 0 to 100 comes with a list of what to fix first. With `--url` it also opens the page in headless Chromium.

The report starts with what the audit found and how much of it it could judge. What it can't judge counts as not passed. When it can't see enough of the tables, the exposed fields or the owners, it gives no total and says why, and `--fail-under` exits with 1. A page alone never gets a total.

Install the dependencies of the app first, because the audit also reads the packages of your own team. A full score is not a security review.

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
