# dud design record

This file records the decisions behind the data model and the registry.
Read it before you change the schema, the challenge or a registry check.
`THREATS.md` gives the threats that each check stops.

## Parts

| Part | Where | Language |
|---|---|---|
| CLI (`dud`) | `src/dud/` | Python 3.9+, standard library and nvidia-ml-py. PyTorch only for the full-test challenge |
| Result schema | `src/dud/schema/result.v1.json` | JSON Schema. The CLI tests and the registry both use it |
| Datasheet values | `specs.yaml` (server copy: `server/src/specs.json`) | YAML |
| Registry | `server/src/` | TypeScript, Cloudflare Workers, D1, R2 (optional) |
| Admin tool | `admin/dud_admin.py` | Python, standard library |

## Result document (schema version 1)

- **Field**: every reading is `{value, status, source, raw_ref, reason, detail}`.
  - `status` is `ok`, `blocked`, `not_supported`, `error` or `skipped`. `value` is null unless status is `ok`.
  - `reason` is a code (for example `hidden_on_supported_model`). `src/dud/text.py` has the text for each code.
  - The visibility map in the report comes from these Fields. It cannot disagree with the values.
- **Raw output**: each entry has the text after redaction (gzip, base64), its SHA-256 and its size. The SHA-256 is of the UTF-8 text before compression.
- **Full-test sections** (null in a quick test):
  - `gpu.diag`: the DCGM result and tests, and the change in ECC counts and the pending row remap state between the start and the end of the test.
  - `gpu.perf`: BF16, FP8 and memory bandwidth, and the values from the load test (sustained BF16, time with slowdown, time at the power limit, maximum temperature). Each one is a Field.
  - `node.p2p_bandwidth`: copy bandwidth for each pair of GPUs.
- **`gpu.verdict`**: the verdict, the result of each grading rule with its text, and (quick test) the newest registry verdict. `node.verdict` combines the GPUs.
- **`attestation`**: reserved for the future. It is null now.
- **`challenge`**: the challenge transcript of a full test (ID, nonce, Merkle roots, samples, times).
- **`registry`**: optional, quick test only. Earlier registry readings of the cards. The registry ignores it.
- **`gpu.load`** (milestone 2 fills it, the registry checks it now):
  `{interval_s, minutes, series: {t_s, sm_clock_mhz, mem_clock_mhz, temp_c, power_w, util_pct, throttle_mask}}`, one value per sample in each list.
- Increase `schema_version` only when an old reader cannot read the new document.

## Card IDs (frozen)

- Card ID = SHA-256 of `"dud-card-v1:uuid:" + lower(trim(UUID))`.
- Serial ID = SHA-256 of `"dud-card-v1:serial:" + upper(trim(serial))`.
- `tests/test_ids.py` freezes both with fixed values. If you must change the scheme, add `dud-card-v2` and keep v1.
- The registry stores HMAC-SHA256(`CARD_ID_PEPPER`, `"card:" + card ID`) and the same for serial IDs. Never change the pepper.
- Registry lookups accept the card ID only, never the serial ID.

## Privacy

- Before any raw output is stored, `ids.redact_smi_xml` replaces `<uuid>` and every `<*serial*>` element with a hash marker. It also removes `<processes>` lists.
- Then `RawStore.scrub` replaces every known UUID and serial anywhere in any raw output.
- The kernel log keeps XID lines only, without `pid=` and `name=`.
- The registry rejects XML that contains a raw UUID.

## Sources

- The `nvidia-smi -q -x` XML is the main evidence, because the registry can read it again and compare.
- NVML gives no raw text to check. dud uses NVML to fill values that the XML does not include, and as a cross-check.
- On a known data center model (`gpumodels.py`), N/A for ECC or row remap values means `blocked`. If ECC mode is disabled, the reason is `ecc_disabled`. On A100 and later, retired pages are `not_supported`.

## Challenge

The challenge proves that a GPU of approximately the claimed speed did fresh work in a time that the server measures.
Code: `src/dud/challenge.py` (client, PyTorch and a pure-Python reference) and `server/src/chalmath.ts` (server).
`fixtures/challenge_vectors.json` makes sure that both give the same numbers.

1. The client sends the card IDs and model keys. The server makes a nonce and, for each GPU, `seed = first 4 bytes of SHA-256("dud-challenge-v1:<nonce>:<card ID>")`.
2. For each GPU, the server sets the size from `specs.yaml`. The number of products is
   `count = target_seconds × FP16 rate × assumed_efficiency / (2·m·n·k)`.
3. The client makes a pool of `pool` A matrices (m×k) and B matrices (k×n) from the seed. Entries are -1, 0 or 1 from a 32-bit hash (`mix32`).
4. Product j is `C_j = (A[a_j] ⊙ t_j) · B[b_q]`:
   - `t_j` is a ±1 vector from the seed. It makes each product different, so the client cannot use one result again.
   - `q = j // batch`, so one GPU call does `batch` products with one B.
   - FP16 tensor cores with FP32 accumulation give exact integers. |C| stays far below 2048.
5. `digest_j = Σ mix32((C_j[i,c] + 32768) XOR key[i,c] XOR salt_j) mod 2^32`. The function is not linear, so the client must have every entry of C_j.
6. The client builds a Merkle tree over the batches of digests (one leaf for each batch of `batch` products) and sends the roots. The server notes the time since step 1 and checks it against the model limits:
   - Minimum: `count × 2mnk / FP16 rate`. Faster is impossible.
   - Maximum: the same at `min_efficiency`, plus `network_allowance_seconds`.
7. The server picks `samples_per_gpu` products at random. For each one, the client sends C_j, the digests of its batch and a Merkle proof for the batch. The server checks three things:
   - The proof matches the root.
   - The digest matches C_j.
   - C_j is correct (Freivalds test: `C·r = A'·(B·r)` for a random r with 16-bit entries, exact in float64).
8. When all samples pass, the challenge is `verified`. A submission can use it one time, before it expires (3 hours).

Why not "BF16 matrices seeded with the nonce, and a hash of the output"?
A plain hash of the output lets a client send any hash and then compute only the entries that the server asks for.
Random BF16 values also make exact checks on the server hard.
The Merkle commit over all digests, and exact integer products, close both problems.

Size: m = n = 128, k = 2048, batch = 512 (`specs.yaml`). Small products keep the server check of one product under 1 ms of CPU, so the registry can run on the Workers free plan.
The GPU does many products (approximately 8.8 million on an H100, 2.8 million on an A100) in large batches.

First real run (H100 SXM, 1 Jan 2027): with `assumed_efficiency` 0.3, the H100 got 132.7 million products and took 535 s (limit 240 s).
The matrix math is a small part of the time. The digest reads each product many times, so the GPU memory speed limits it.
A Merkle leaf for each product also cost more than 100 s of CPU. Now there is one leaf for each batch, `assumed_efficiency` is 0.02 and `min_efficiency` is 0.004 (210 s for an H100).
Because memory speed limits the digest, the time check is a weak check of the GPU model. A later design must make the matrix math the largest part of the time.
`min_efficiency` is wide until calibration: a fast consumer GPU can also pass the time check.

To calibrate: run real full tests on each model and record `server_elapsed_ms`. Then set `min_efficiency` (and `assumed_efficiency`) in `specs.yaml` so that honest runs pass with a margin and slower GPUs fail.

## Transparency log

The transparency log lets users find out if the registry changes or removes data after it accepts it.
Code: `server/src/log.ts` (registry), `src/dud/translog.py` (client), `.github/workflows/log-witness.yml` (a public copy of the heads).

1. When a reading becomes visible to lookups, the registry makes its reading hash:
   `SHA-256("dud-log-v1:reading:" + client card ID + ":" + canonical JSON of the reading)`.
   The canonical JSON is the reading as a lookup shows it, with sorted keys and no spaces. The registry stores the text and the hash with the reading.
2. The registry adds a log entry: `{"v":1,"type":"reading","fp":"<reading hash>"}`.
   A quarantine or the end of a quarantine adds `{"v":1,"type":"account","account":"<SHA-256 of the account ID>","status":"..."}`.
3. Each hour, a cron run gives the waiting entries a sequence number and chains them:
   `leaf = SHA-256("dud-log-v1:leaf:" + entry)`, `chain = SHA-256("dud-log-v1:chain:" + previous chain + leaf)`. The chain before entry 1 is 64 zeros.
4. The first cron run of each UTC day records the head of the day: the latest chain value.
5. `GET /v1/log/heads` is public. It has only days and chain values: no data and no counts.
   The GitHub workflow saves the heads in `log/heads.json` each day, and fails if a saved head changes.
6. Accounts with access can download all entries (`GET /v1/log`). `dud log` calculates the chain again, compares each head, and keeps a copy of the heads in `~/.dud/log_heads.json`.
7. Each lookup reading has `log: {seq, fp, canonical}`. `dud quick` checks that the reading hash matches the text and that the text matches the reading. A difference gives the finding `registry_log_mismatch`.
8. Each accepted submission gives a receipt (the reading hash of each GPU). `dud log` checks that the receipts of your full tests are in the log.

What it shows: a change to an accepted reading, a removed reading, or a rewritten history.
What it does not show: that a reading is true. The submission checks do that.
It also does not stop the registry from refusing a submission, or from hiding the log.

## Full test (milestone 2)

Code: `src/dud/fulltest.py`, `src/dud/collect/dcgm.py`, `src/dud/bench/`.

1. Collect identity and history.
2. DCGM: `dcgmi diag -r 3 -j`. dud starts `nv-hostengine` if `dcgmi` cannot connect. DCGM runs before dud starts CUDA, because DCGM can refuse to test a GPU that another process uses. If `dcgmi` is not installed, dud asks to install DCGM 4 with apt from the NVIDIA CUDA package source (`src/dud/dcgm_install.py`). This works on Ubuntu and Debian, as root or with sudo. `--install-dcgm` installs without a question. If dud cannot install DCGM, it records the reason and continues.
3. The registry challenge (section "Challenge"). It is after DCGM and is still inside the 3-hour nonce window.
4. Performance tests with PyTorch, one GPU at a time: BF16 (8192 × 8192), FP8 (`torch._scaled_mm`, compute capability 8.9 and later), memory bandwidth (a 2 GiB device copy), and copy bandwidth for each pair of GPUs.
5. Load test: BF16 matrix multiplies on all GPUs together for `--load-minutes` (default 15). Each second, dud records the SM and memory clocks, temperature, power, utilization, NVML throttle reasons and the BF16 speed in that second.
6. dud reads `nvidia-smi -q -x` again (`smi_q_x_after`) and records the change in ECC counts.
7. Grading.

dud sets `CUDA_DEVICE_ORDER=PCI_BUS_ID` and removes `CUDA_VISIBLE_DEVICES`, so that CUDA, NVML and nvidia-smi use the same GPU numbers. Use `--gpus` to select GPUs.

Mock mode takes the performance values and the load parameters from `fixtures/<name>/bench.json`. It makes a load series at once, with a fixed random seed.

## Grading

- The rules are in `grading.yaml`. Code applies them and knows only four checks: `max`, `is`, `not_in` and `min_spec_fraction`.
- KILL beats UNKNOWN, and UNKNOWN beats KEEP. A rule with `if_missing: skip` (DCGM, bank availability) does not make UNKNOWN when its value is missing.
- Throttling counts only thermal and hardware slowdown (NVML bits 0x8, 0x20, 0x40 and 0x80). The power cap (0x4) is normal under full load, so it does not count.
- The limits are first estimates. Calibrate them with real runs: sustained BF16 55 % of the datasheet, memory bandwidth 70 %, slowdown 10 % of the load time.
- Quick test: history rules only, then the registry. In sequence:
  1. A local KILL wins.
  2. Any KILL in the registry for the card gives KILL.
  3. A KEEP from a full test in the last `registry_recent_days` (30) days says "start your work", but only if no aggregate count went up after that test.
- The registry calculates its own verdict with a copy of the engine (`server/src/grade.ts`) and stores it with the reasons. `server/test/units.test.ts` checks that both engines give the same results on every fixture.

## Registry

### Storage

- D1 (`server/migrations/0001_init.sql`):
  - People: `accounts`, `tokens` (SHA-256 only).
  - Tests: `challenges`, `submissions`, `submission_checks` (the log of every check).
  - Cards: `cards`, `readings` (one row for each GPU in each submission), `raw_hashes`, `card_unlocks`.
  - Abuse defenses: `daily_usage`, `request_networks`, `admin_flags`, `audit_log`.
- R2 (private, optional): `submissions/<submission ID>.json.gz`, the full result file with all raw output. The default deploy has no R2: the registry keeps only readings and raw hashes.

### Submission checks, in sequence (`server/src/submit.ts`)

| Check | Fail result |
|---|---|
| `schema`: the document matches result.v1.json | reject |
| `mode`: full test, not mock | reject |
| `challenge`: own, verified, not used, not expired, same nonce | reject |
| `card_ids`: the same GPUs and models as the challenge | reject |
| `raw_hashes`: each raw output decodes and matches its SHA-256 and size | reject |
| `replay`: no nvidia-smi XML or performance log that an earlier submission had | reject |
| `parsed_values`: values match the server's own reading of the XML | reject |
| `specs`: model key, memory and default power limit match `specs.yaml` | reject |
| `timing`: start, finish, duration, challenge time and nvidia-smi time agree | reject (flag if the time cannot be checked) |
| `load`: a load series exists (if `REQUIRE_LOAD`) and is physically possible | reject |
| `counters`: no aggregate counter lower than an earlier reading of the card | flag |
| `account`: active account, GitHub account at least 30 days old | flag |
| `verdict`: the registry calculates the verdict with grading.yaml and logs it next to the client's verdict | never fails |
| `access`: all GPUs tested, and no card gave access to another account in 30 days | no access (the data is still accepted) |

Any reject: the submission is `rejected`. Else any flag: `flagged` (stored, no access, admin review). Else `accepted`.

### Access

- An accepted submission that passes `access` sets `access_until = now + ACCESS_DAYS`.
- Each lookup and each stats request counts against `DAILY_LOOKUP_QUOTA`. The count goes up before the data goes out.
- Quarantined accounts have no access, and their readings are not shown.

### Trust

- New accounts start at trust 0.2. Lookups mark readings from trust below 0.5 as "low".
- After each accepted submission, the registry compares the readings with other contributors' accepted readings of the same cards. The model and memory must match, and counters must be in time order. Agree: +0.05. Disagree: -0.2 and an admin flag.
- Stats use the latest accepted reading of each card, weighted by trust. One contributor has at most `CONTRIBUTOR_CAP` of the weight.

## Decisions from the owner

31 Oct 2026, milestone 1:

- Registry server: TypeScript on Cloudflare Workers.
- API address: `*.workers.dev` for now. `DUD_API_URL` overrides the address in the CLI.
- An aggregate counter that is lower than an earlier reading of the same card: flag, keep, no access, admin review.
- `dud quick` does not send readings to the registry in v1.
- Package name on PyPI: `dud-gpu` (`dud` is taken). The command is `dud`.

31 Oct 2026, milestone 2 (after milestone 3):

- Value proposition: `dud quick` tells a renter to start work when a recent full test gave KEEP, and warns about a KILL in the registry.
- DCGM runs before the challenge and the performance tests. dud asks before it installs DCGM.
- The registry calculates its own verdict. `REQUIRE_LOAD` is on.
- DCGM output is not a replay signal: two honest runs on one node can give the same text.

31 Oct 2026, milestone 3:

- The registry came before milestone 2. `REQUIRE_LOAD` is off until the CLI has the load test. Turn it on before launch.
- The challenge uses exact FP16 integer products and a Merkle commit. See "Challenge" above.
- A submission gives access only if it tests all GPUs on the node.
- If any GPU in a submission gave access to another account in the last 30 days, the submission gives no access.
- Quarantined accounts lose access.

## Values to check against real output

Checked on real nodes (A100 SXM4 40GB, 31 Oct 2026; H100 SXM5 80GB HBM3, 1 Jan 2027, both on Vast.ai):

- XML element names for bank availability: real drivers (595, 615) use `row_remapper_histogram/row_remapper_histogram_*`. The client and the registry read both that name and the old name.
- The number of banks: 2560 for H100 SXM5 80GB and 640 for A100 SXM4 40GB.
- NVML memory total and nvidia-smi `fb_memory_usage/total` are the same value.
- The product name `NVIDIA H100 80GB HBM3` gives the model key `H100-SXM5-80GB`.
- The DCGM JSON format (DCGM 4, installed by `--install-dcgm`).
- The grading limits pass a healthy H100: sustained BF16 68 % (limit 55 %), memory bandwidth 90 % (limit 70 %).

Not checked yet:

- Product names in `gpumodels.py` (and `server/src/models.ts`) for H200 and H100 NVL.
- The other values with `verify: true` in `specs.yaml`.
- The challenge time limits (`min_efficiency`, `assumed_efficiency`). Second real run (H100 SXM, dud 0.2.1, 2 Jan 2027): 8.8 million products in 28.1 s (limit 210 s). The registry accepted the submission. One run on one model is not a calibration. Measure A100 and other models before the limits get narrower.
