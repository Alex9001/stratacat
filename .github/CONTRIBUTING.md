# Contributing to Stratacat

## Development setup

Clone the repository and run the commands below from its root on a 64-bit Linux development host. Install Bash, Git, curl, GNU coreutils, tar with xz support, Node.js 22, a Go toolchain that satisfies both module manifests, Python 3.12, and the Gecko build dependencies. The project scripts accept either a system `python3.12` or a managed Python 3.12 installed with `uv python install 3.12`. [Mozilla Linux build prerequisites](https://source.firefox.dev/docs/setup/linux_build.html)

Use the Firefox ESR source pinned in [`upstream.lock`](../upstream.lock). The fetch script verifies the archive checksum, and the patch script prepares the source tree with the repository overlay.

```sh
./scripts/fetch-upstream.sh
./scripts/apply-patches.sh
./scripts/build.sh
```

## Testing

Run the Node unit tests and Go race tests from the repository root.

```sh
node --test tests/unit/*.test.mjs overlay/browser/components/brandbrowser/content/brand-ui.test.mjs
go test -C tools/vpn-bridge -race ./...
go test -C tools/agent-mcp -race ./...
```

After building Gecko, run `./scripts/test.sh` to run the wrapper's Node and Go checks followed by the Gecko xpcshell (`mach xpcshell-test`) and headless browser-chrome mochitest (`mach mochitest --headless`) suites. To focus on a Gecko suite, pass its directory to the wrapper, which dispatches to `mach test`.

```sh
./scripts/test.sh browser/components/brandbrowser/tests/unit/
./scripts/test.sh browser/components/brandbrowser/tests/browser/
```

## Patch series

- Add upstream Firefox patches under `patches/` and list their filenames relative to that directory in `patches/series`, in application order. Blank lines and `#` comments are allowed.
- Prepare patches against the pinned Firefox ESR tree with any earlier patches in the series applied. Require exact context matching. If you use GNU `patch` to verify a patch manually, pass `--fuzz=0`. The repository script uses `git apply` for its check.
- Run `./scripts/apply-patches.sh --check` after fetching upstream to verify that the complete series applies cleanly.

## Pull requests

Target `main` with a focused change. Describe the problem, the change, and how you verified it. Link related issues and include screenshots for visible changes when helpful. Add or update tests for changed behavior and report any relevant checks you could not run. Contributions are covered by the [Mozilla Public License 2.0](../LICENSE).

Use the private process in the [security policy](SECURITY.md) for vulnerability reports and coordinate any fix with the maintainers before opening a public pull request.
