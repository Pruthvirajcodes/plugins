# Command Line

The `ardia` command as an Ardia plugin: drive Ardia from your terminal or an agent.
Its manual is [docs/cli.md](docs/cli.md).

Ardia ships this plugin built in as one of its official plugins. Install it in one click from **Settings › Plugins**
(or the onboarding step that offers it); once installed it stays, with no switch to turn it off. Installing copies it
into `~/Library/Application Support/Ardia/Programs/cli/`, checks the copy against the digest the release signed, and
links `~/.local/bin/ardia` to it. An `ardia` installed the old way is adopted on update with no click: its link moves
to the new copy, and `~/Library/Application Support/Ardia/CLI/current` points at it, so paths saved through the old
home keep working. Installing turns on "Let the ardia command control Ardia", as the sheet says; after that the setting
is yours. The program runs as you, outside Ardia's sandbox, like anything you install.

It declares:

- `official` and `alwaysOn`, which only a plugin built into Ardia may declare, and the `terminal.fill` icon (`official` lists it among
  Ardia's official plugins; `alwaysOn` means once installed, it stays);
- `programs`: `ardia` (`bin/ardia`), with `afterUpdate` run once per new version, as `install.sh` did after an upgrade:
  `skills install --auto`, `skills refresh`, `computer refresh`;
- the `control` permission.

It has no helper, page or tools.

## Triage a problem

```sh
ardia triage                         # print a prompt you can review or paste
ardia triage --agent codex            # launch your installed Codex in a terminal
ardia triage --agent claude --app-version 0.2.49
```

Triage works even if Ardia won't open. It tells the agent which CLI ran, asks which app build actually
had the problem, points you at known issues and release tags, and helps draft an issue for you to review.
It doesn't read logs, profiles, tabs or settings, and doesn't post or edit anything. Share only reviewed,
redacted evidence. An explicit `--agent` starts the provider with its own sign-in in a temporary directory
and restricted tooling. If the installed agent does not support those options, use `ardia triage --print`.
Pass `--model MODEL` only with `--agent`.

## Build

```sh
plugins/cli/build.sh <out dir>
```

This writes `<out dir>/cli`, the plugin folder Ardia bundles, packed as `cli-plugin-<version>-<platform>.tar.gz`,
plus the command's tarball `ardia-cli-<version>-<platform>.tar.gz` for Linux and hand installs, each with its
`.sha256`. `bin/ardia` is the TypeScript command as one Bun executable, with its Node-API addon `bin/ardia-libc.so`
beside it and esbuild in `libexec/`; there is no Python and no Rust in it. The version is `plugin.json`'s
(`ARDIA_PLUGIN_VERSION` overrides it for a local build). It needs Bun 1.3.14 and a C compiler; `scripts/build.sh --help`
lists the rest.

## Release

The command has its own version and releases, apart from Ardia's. Bump `version` in `plugin.json`, merge, and push
`cli-v<version>`: `.github/workflows/cli-release.yml` builds macOS and Linux with Bun, and publishes the release with
every artifact and its `.sha256` (pull requests run it as a dry run). Ardia then pins it with
`scripts/release/official-plugins.py pin cli <version>` in ardia-browser/ardia, and its next release bundles, signs
(Developer ID, hardened runtime) and notarizes it (`docs/cli.md` › Build and release).

## Test

```sh
cd plugins/cli/ts
bun install --frozen-lockfile --ignore-scripts
sh scripts/build.sh
bun run test
bun run test:replay
bun run test:parity
```

`bun run test` runs every file under `ts/tests` except `ts/tests/parity` and the m3 replay corpus, in parallel.
`bun run test:replay` replays the m3 recordings (`ts/tests/m3/replay-corpus.test.ts`, macOS only) by themselves,
since the replay diverges when other test files take its CPU (#192). `bun run test:parity` runs the
parity cases: each `ardia` call in `ts/tests/parity/cases` checked against its captured result (`docs/cli.md` › Test).
Both need the built `ts/dist/ardia-ts`. No test needs Python. `ts/assets/plugin.schema.json` is ardia's published
`docs/plugin.schema.json`; CI compares it with ardia main and fails when they differ, so copy it over.

A test that feeds a child a fixed input passes it as `stdin: Buffer.from(...)` to `Bun.spawn` (or `input` to
`spawnSync`), never `proc.stdin.write(...)` then `proc.stdin.end()`. Bun 1.3's FileSink keeps small writes in a
userspace buffer, reports them as written, and `end()` can close the pipe before they reach it, so the child reads an
empty stdin and EOF. A test that writes to a child over time spawns it with `Bun.spawn` and awaits
`proc.stdin.flush()` after each write and before `end()`. The stdin of `node:child_process` in Bun wraps the same
FileSink in a stream that has no `flush()` method, so it can't be fed safely this way.

Nothing passes `"pipe"` past stdio 2 to `node:child_process` (`stdio: [.., .., .., "pipe"]`, `child.stdio[3]`). Bun 1.3
wraps that descriptor in a socket that closes it, and its subprocess closes the same number again when it's garbage
collected, by which time the number belongs to something else: a folder, a socket, Bun's own kqueue.
`tests/no-extra-child-pipes.test.ts` parses every file under `ts/src` and `ts/tests` with the TypeScript compiler and
fails on a `stdio` option whose array has `"pipe"` past index 2, or on `stdio[3]` and later read as `.stdio[n]`,
`.stdio?.[n]` or `["stdio"][n]`. To hand a child a descriptor past 2, redirect it from one of 0-2 in a shell, with the
program as the shell's `$0`: `sh -c 'exec "$0" daemon 3>&1 1>&2' /path/to/ardia-core`.

The command and Ardia talk over the control socket, whose protocol both sides check at `hello`
(`ts/src/protocol.ts` `PROTOCOL`, `MIN_APP_PROTOCOL`; ardia's `automationMethods.ts` `PROTOCOL`,
`MIN_CLIENT_PROTOCOL`): raise your minimum when you need the other side's newer behaviour, and the mismatch says which
one to update.
