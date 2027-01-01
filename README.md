# dud

dud checks the health of a rented NVIDIA data center GPU.
It reads the identity and the history of each GPU on a node, and writes a result file and a report.
A full test also goes into a shared registry, card by card, like a vehicle history report for GPUs.

This is version 0.2.2.
It has the quick test, the full test with DCGM, performance tests and a load test, verdicts, login and the registry.

## Status

- All tests pass in mock mode and against the local dev registry.
- dud did full tests on real GPUs on Vast.ai, with DCGM: an A100 SXM4 40GB (31 Oct 2026) and two H100 SXM5 80GB (1 and 2 Jan 2027). All verdicts were KEEP. The fixes from these runs are in the code. The runs themselves are not in git.
- The registry accepted its first verified full test (H100 SXM5 80GB, 2 Jan 2027). The registry challenge took 28.1 s, and the limit is 210 s. The time limits come from H100 runs only, so they are not final.
- The registry is online at https://dud-registry.shoryajain99.workers.dev on the Cloudflare Workers free plan. GitHub sign-in works (`dud login`).
- dud is on PyPI as `dud-gpu`. Install it with `pip install dud-gpu`.

**Skip the test when someone already did it.**
`dud quick` takes approximately 1 minute.
If another renter did a full test of the GPU recently and the verdict was KEEP, start your work.
If the registry has a KILL verdict for the GPU, dud tells you.

## Website

The website is one page in `site/index.html`. It has no build step.
It explains the value of dud: skip the GPU test when someone already did it.
It shows the KEEP and KILL outcomes, the steps, an example card record, and a tool that calculates a card ID in the browser.

- Address: https://dud.shoryajain99.workers.dev
- To see it on your computer, open `site/index.html` in a browser.
- To update the website, do `docs/DEPLOY.md`, step 11.
- The links on the page go to the GitHub repository: https://github.com/Shorya-Jain/dud

## Commands

| Command | What it does |
|---|---|
| `dud quick` | Reads identity and history (approximately 1 minute), and gives a verdict for each GPU. If you have registry access, it uses the earlier full tests of each GPU. |
| `dud full` | Reads identity and history, runs the DCGM diagnostic, does the registry challenge, runs the performance tests and a load test, gives a verdict, and sends the result to the registry (approximately 30 to 60 minutes). An accepted full test gives 30 days of registry access. |
| `dud login` | Signs you in with GitHub. Use a browser on any computer or phone. |
| `dud status` | Shows your account, your access and your lookups today. |
| `dud logout` | Deletes your token from this computer. |
| `dud log` | Checks the transparency log of the registry: no accepted data changed or disappeared. Full check with registry access. |
| `dud report <file>` | Shows the report for a saved result file. |

Flags: `--provider <name>`, `--gpus 0,1`, `--out-dir <folder>`.
`dud full` also has `--no-submit`, `--skip-dcgm`, `--install-dcgm` and `--load-minutes N`.
`dud quick` also has `--offline`.

## Run a test

1. On the node, install dud: `pip install dud-gpu`
2. Sign in: `dud login`
3. Run the full test: `dud full --provider <name of the provider>`
4. Read the report in `dud-results/<folder>/report.md`.

To get a newer version, use `pip install --upgrade dud-gpu`.

The full test needs PyTorch with CUDA.
If PyTorch is not installed, dud asks before it installs it.

The full test uses the DCGM diagnostic.
If DCGM is not installed, dud asks before it installs it (Ubuntu or Debian, as root or with sudo).
To install DCGM without a question, use `--install-dcgm`.
If dud cannot install DCGM, the full test continues without the DCGM diagnostic.

## Verdicts

Each GPU gets one verdict:

| Verdict | Meaning |
|---|---|
| KEEP | All checks passed. |
| KILL | A check failed, for example uncorrectable ECC errors since the last reset, a pending or failed row remap, low bank availability, a DCGM failure, low sustained performance or constant throttling. |
| UNKNOWN | dud cannot read a key value, for example because the provider blocks ECC data. |

The rules and their limits are in `grading.yaml`. The report explains each verdict.
The registry calculates its own verdict with the same rules. It does not use the verdict that the client sends.

## The registry

- Anyone can run dud.
- Only accounts with an accepted full test in the last 30 days can read the registry.
- Each account can do 100 lookups each day.
- A lookup needs the card ID, which is the SHA-256 hash of the GPU UUID. There is no list of cards.

- The transparency log shows if the registry changes or removes accepted data. Its head of each day is public, and `log/heads.json` keeps a copy in git.

`THREATS.md` tells how the registry stops fraud, and what it cannot stop.
`docs/DEPLOY.md` tells how to put the registry on Cloudflare.
`docs/API.md` lists the registry requests.

## What leaves the node

- dud replaces each GPU UUID and serial number with its SHA-256 hash before it writes or sends a file.
- dud removes process names and process IDs from the raw output.
- `dud quick` sends only card IDs (to look up history). `dud full` sends the result file.

## Mock mode (no GPU)

Mock mode uses recorded raw output from the `fixtures/` folder.

1. Set `DUD_MOCK=1`.
2. Set `DUD_FIXTURE` to a fixture name, for example `container_ecc_hidden`.
3. Run `dud quick` or `dud full`.

The registry does not accept mock results. The local dev server does (see below).

## For developers

See `docs/DESIGN.md` for the data model and the challenge, and `docs/GLOSSARY.md` for the terms.

```
python3 -m venv .venv
.venv/bin/pip install -e '.[dev]' pyyaml
.venv/bin/python -m pytest          # CLI tests (an end-to-end test starts the dev server)
cd server && npm test               # registry tests (Node 22.18 or later, no install needed)
node server/dev.ts                  # local registry for tests by hand
```

After a change to `specs.yaml` or `grading.yaml`, run `.venv/bin/python scripts/build_specs.py`.
After a change to the fixtures or the schema, run `.venv/bin/python scripts/make_server_fixtures.py`.

To publish a new version on PyPI:

1. Change `version` in `pyproject.toml`. PyPI does not accept the same version two times.
2. Make the files: `rm -rf dist && .venv/bin/python -m build`
3. Check them: `.venv/bin/python -m twine check dist/*`
4. Upload them: `.venv/bin/python -m twine upload dist/*` (user name `__token__`, password: a PyPI API token).
