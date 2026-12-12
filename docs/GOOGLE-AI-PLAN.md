# Google AI Ultra in official Pi

Use the native `google-ai-ultra` provider in [official Pi](https://docs.pi.dev/latest/subscriptions#google-ai-ultra-plan). The npm release `@earendil-works/pi-coding-agent@1.10.0` includes it. Pi 1.0.4 does not. Installing a plugin does not add eligibility to an older host. Steak Pi does not register the earlier `google-ai-plan` port or supply an OAuth client.

Google [lists eligible apps and account restrictions](https://ai.google.dev/gemini-api/docs/google-ai-plan-in-other-apps). Use only the official eligible app. Do not copy another app's client or login into a fork, extension or proxy. The pilot is scheduled through January 9, 2027. Google may log and review requests under its [Unpaid Services terms](https://ai.google.dev/gemini-api/terms#unpaid-services). Do not send confidential or regulated code.

In official Pi, `/login google-ai-ultra` connects an eligible personal Google AI Ultra account. Pi manages the sign-in. Choose the **Google AI Ultra plan** provider under `/model`. The model ID does not include the thinking level.

| Native model in Pi 1.10.0 | Thinking levels |
| --- | --- |
| `google-ai-ultra/gemini-4-neon` | low, medium, high, xhigh |
| `google-ai-ultra/gemini-4-hydrogen` | low, medium, high, xhigh |
| `google-ai-ultra/gemini-4-carbon` | low, medium, high |
| `google-ai-ultra/gemini-3.5-flash-lite` | minimal, low, medium, high |

## Allowance and local usage

All four models and all connected eligible third-party apps share **one monthly allowance**. [Antigravity CLI](AGY.md) (`agy`) has a separate weekly limit. The `google` API-key provider and Vertex AI do not use this allowance.

`/google-ai-ultra-status` with Steak Pi loaded shows locally recorded session tokens by direct model. It does not sign in, make requests or read the CLI's meter. `/session` is Pi's own session summary. Pi 1.10.0 does not expose a remaining-balance method on the provider. The status command reports **unknown**, not a percentage inferred from tokens. Pi reports exhausted allowance and a reset time when Google supplies one. Do not automatically switch to paid API access.

Steak Pi recognizes the native plan without a paid-route entry. It requires Pi's subscription OAuth proof for the exact `google-ai-ultra` provider, `google-interactions` API and `https://generativelanguage.googleapis.com/v1beta` endpoint. The request must carry Pi's matching OAuth authorization, with no API-key override. Operator model-family pins still apply. This neither selects a default route nor proves available quota.
