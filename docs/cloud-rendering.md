# Rendering recordings in the cloud: options and costs

Written 2026-12-10. The render speeds are measured on this project's desktop (RTX 2060 Super, Ryzen 7 3700X)
with [tools/render](../tools/render). Cloud prices come from public price lists and trackers checked the same
day (see [Sources](#sources)), and they move, so check them before deciding. **No cloud GPU has been measured
yet**: the T4 and L4 speeds below are estimates.

## Summary

- **Cost:** a novel costs about **$0.05–0.25** to render on a cloud GPU. At a few books a month that is
  under $1 on any of the options below, so the choice should rest on simplicity and reliability, not price.
- **Serverless fits well.** Scaling to zero means nothing is paid between books. The work splits into
  small, idempotent units (segments), and a cold start of up to about a minute is small next to a
  20-minute render.
- **Waiting for cheap compute works, but the time of day hardly matters.** Serverless prices are flat and
  spot prices move slowly. The real discount is interruptible capacity (spot, preemptible, flex-start),
  about 50–70% off on-demand, which the segment design tolerates well: work lost to an interruption is at
  most the segments in flight.
- **Recommendation:**
  1. Keep the desktop as the main worker, through a queue on the reader server.
  2. Add a serverless GPU worker as the fallback when the desktop is off.
  3. Use spot or flex-start batch only if usage grows to dozens of books a month.

## How much work a book is

A typical novel is 90,000 words, which is about 6 hours of audio at Kokoro ×1.3
(see [prerender-feasibility.md](prerender-feasibility.md)). All of it is Kokoro inference: segmenting,
Opus encoding and upload take under 1% of the time.

| Machine | Backend | Speed | One novel |
|---|---|---|---|
| RTX 2060 Super (measured) | CUDA, 3 segments at once | 19.4× realtime, ~5,500 words/min | ~19 min |
| Ryzen 7 3700X (measured) | CPU, 4 threads | 2.8× realtime | ~2 h 10 min, ~8.6 vCPU-hours |
| RTX 2060 Super (measured) | DirectML | 3.7× realtime | ~1 h 35 min, and its word timings fail the 10 ms check |
| M2 (measured earlier) | WebGPU in the browser | 4.9× realtime | ~1 h 15 min |
| NVIDIA T4 (estimate) | CUDA | ~15–20× | ~20–25 min |
| NVIDIA L4 (estimate) | CUDA | ~25–40× | ~9–15 min |

The model is small (82M parameters) and mostly sequential, so kernel launch latency matters more than raw
GPU throughput. A bigger GPU helps less than its price suggests, and running 2–3 segments at once matters
more: on the 2060 Super, 3 at once gave 1.9× the throughput of one at a time.

## Options and costs per novel

Price ranges were checked on 2026-12-10. GPU times use the estimates above.

| Option | Billing | Price | Per novel | Notes |
|---|---|---|---|---|
| **The desktop** (2060 Super) | owned | electricity | **~$0.01** | Already built: `npm run render -w @reader/render` |
| **The home server's CPU** | owned | electricity | ~$0.01–0.02 | Slow (hours), but fine overnight. Today's voice server is limited to 2 CPUs |
| **AWS g4dn.xlarge (T4), spot** | interruptible VM | ~$0.20–0.23/h in us-east-1 | **~$0.07–0.09** | Can be interrupted at any time; AWS Batch can run it as a job |
| AWS g4dn.xlarge, on-demand | VM | ~$0.53/h | ~$0.16–0.21 | |
| AWS g6.xlarge (L4), spot | interruptible VM | ~$0.40–0.66/h, depending on region | ~$0.06–0.17 | |
| **Modal (T4)** | serverless, per second | ~$0.54/h for the GPU, plus CPU and memory | **~$0.20–0.25** | Scales to zero; Python-first, which suits the CUDA runner |
| RunPod serverless flex (16 GB class) | serverless, per second | from ~$0.58/h | ~$0.20–0.25 | Scales to zero; billing includes cold start and idle timeout |
| Google Cloud Run (L4) | serverless, per 100 ms | ~$0.67/h for the GPU; ~$1.05/h with the minimum 4 vCPU and 16 GiB | ~$0.16–0.26 | Scales to zero; no committed-use discount on GPUs |
| AWS Lambda (CPU) | serverless | per GB-second | ~$1, by rough estimate | Not recommended: slow on CPU, and the 15-minute limit forces splitting the work |
| Hosted Kokoro APIs (e.g. Together AI) | per audio hour | ~$0.06 per audio hour | ~$0.36 | **Not usable:** they return audio only, without the per-token durations the exact word timings need |

Storage is negligible: a novel is about 63 MB at Opus 24 kbps, and it stays on the home server.

## Serverless: what changes

The CLI's pipeline carries over, with three changes:

1. **The browser sends the segment list.** When a recording is queued, the browser has already opened the
   book, so it can upload the segment list: key, words and word range per segment, about 1–2 MB for a
   novel. The worker then never parses books, so it needs no Chrome and no book loaders, and the server
   still never parses books.
2. **Opus encoding.** Today the CLI encodes with Chrome's WebCodecs encoder so that the codec delay matches
   the player's. A cloud worker can either:
   - run headless Chrome too (a Playwright base image), or
   - switch to libopus after passing the CLI's click test (`decode()` in Chrome must put a click within
     1 ms of where Chrome's own encoder puts it).
3. **Reaching the server.** The server has no auth; Tailscale is its only access control. A cloud worker
   needs one of:
   - an ephemeral Tailscale auth key in the container, so it joins the tailnet for the job, or
   - a small worker endpoint with a token, exposed through Tailscale Funnel or a tunnel, that hands out
     jobs and accepts segments.

Cold starts mean a container image of several GB (CUDA and cuDNN) plus the 326 MB model. Pulling them takes
roughly 30–90 s, and loading the model takes about 5 s. Each start should therefore render a whole book or a
large batch of segments, never one segment per call.

## Deferring work to cheaper compute

The idea: render what the listener needs now, then let the rest wait for cheap capacity, with no promise
of when it finishes.

### Why the design tolerates interruption

- **Each segment is a finished unit of work.** It is keyed by its own words and stored as soon as it is
  encoded.
- **Workers resume where others stopped.** A new worker asks which keys exist and skips them, which the CLI
  already does (see the resume test in the README).
- **Interruptions cost little.** A preempted worker loses at most the segments in flight: 3 segments, about
  a second of GPU time.

### Two levels of urgency

| Level | What | Who renders it |
|---|---|---|
| **Now** | From the reading position to about an hour ahead | The first worker available: the desktop if it's on, else serverless GPU, else live in the browser as today |
| **Later** | The rest of the book | The cheapest worker that turns up: the desktop when idle, a spot or flex-start batch job, or the home server's CPU overnight |

The "now" level is small. At 19× realtime an hour of listening is about 3 minutes of rendering, and playback
can start after the first segment, since listening uses 1× while rendering runs at 15–20×.

### What actually saves money

- **Interruptible capacity:** about 50–70% off on-demand (AWS spot, GCP Spot VMs and flex-start, Azure spot,
  RunPod and Vast.ai interruptible machines).
- **Owned hardware when idle:** the desktop, or the home server overnight. This is close to free.
- **Not the time of day.** Serverless prices are flat, and spot prices change slowly. "Wait for the cheap
  hour" saves little; "wait for spare capacity" is what pays.

At about $0.20 per novel on-demand, deferring saves about $0.10–0.15 per book. That is worth doing only at
volume, or as a free side effect of a queue the desktop and the home server drain anyway.

## Proposed design

1. **A render queue on the reader server.**
   - A table of jobs: recording id, the segment list from the browser, an urgency level, and a
     `notBefore` time.
   - Workers ask for work, send back segments through the existing `PUT /v1/recordings/:rid/seg/:key`, and
     report progress.
2. **Workers**, all speaking the same small protocol:
   - **The desktop:** a "watch the queue" mode for the existing CLI, which takes the first job when idle.
   - **Serverless GPU** (Modal or RunPod): woken by the server when "now" work waits and no desktop has
     answered within a short time.
   - **Optionally, spot or flex-start batch jobs** for "later" work, only once the volume justifies them.
   - **Optionally, the home server's CPU** for "later" work overnight, at low priority.
3. **In the app:** "Record this book" adds a job in place of rendering in the tab. The Recording panel shows
   where it is: queued, rendering on which worker, or done.

## Still to check before building

- **T4 and L4 speed.** Run `npm run bench -w @reader/render` on a cloud T4 and L4; the CUDA runner is the
  same on Linux.
- **libopus against Chrome's encoder**, with the click test above, to decide whether cloud workers need
  Chrome.
- **Cold start time** on the chosen serverless platform, with the CUDA image and the model.
- **How the worker reaches the server:** an ephemeral Tailscale node, or a token endpoint.

## Sources

Checked 2026-12-10:

- Modal: [HostFleet's guide](https://www.hostfleet.net/modal-pricing-guide-2026/), [Spheron](https://www.spheron.network/blog/modal-gpu-pricing-2026-per-second-billing/), [continuumcode](https://continuumcode.ai/guides/modal-pricing/)
- RunPod: [RunPod Serverless](https://www.runpod.io/product/serverless), [gpurentalprices](https://gpurentalprices.com/providers/runpod), [Aliteq](https://aliteq.com/runpod-serverless-pricing-explained-2026)
- AWS EC2: [g4dn.xlarge on DoiT](https://www.doit.com/compute/compute/aws/us-east-1/g4dn.xlarge), [Holori](https://calculator.holori.com/aws/ec2/g4dn.xlarge), [devzero g4dn](https://www.devzero.io/instances/aws/g4dn.xlarge), [devzero g6](https://www.devzero.io/instances/aws/g6.xlarge)
- Google Cloud Run: [Cloud Run pricing](https://cloud.google.com/run/pricing), [usage.ai](https://www.usage.ai/blogs/gcp/cloud-run-pricing/)
- Kokoro hosting: [Together AI](https://together.ai/models/kokoro-82m), [RunPod guide](https://www.runpod.io/articles/guides/kokoro-tts-on-runpod)
