# AioLM documentation

Guides and reference for installing and using AioLM.

## Get started

| Topic | English | 한국어 | 日本語 | 中文 |
| --- | --- | --- | --- | --- |
| Overview | [English](../README.md) | [한국어](guides/overview.ko.md) | [日本語](guides/overview.ja.md) | [中文](guides/overview.zh.md) |
| Install, update and uninstall | [English](guides/install.md) | [한국어](guides/install.ko.md) | [日本語](guides/install.ja.md) | [中文](guides/install.zh.md) |
| Command-line interface | [English](guides/cli.md) | [한국어](guides/cli.ko.md) | [日本語](guides/cli.ja.md) | [中文](guides/cli.zh.md) |
| Security | [English](SECURITY.md) | [한국어](policies/security.ko.md) | [日本語](policies/security.ja.md) | [中文](policies/security.zh.md) |

To build installers yourself, see [Build from source](guides/install.md#build-from-source).

## Use AioLM

The following guides are in English.

- **Choose an inference engine and model formats:** [Inference runtimes](reference/inference-runtimes.md) covers llama.cpp, vLLM and MLX, model search and downloads, multimodal input and portable runtime archives.
- **Connect another engine:** [External engine connections](reference/automatic-engine-connections.md) covers automatic discovery and advanced manual registration.
- **Watch hardware, models and throughput:** [Monitor and live telemetry](reference/dashboard.md) explains each value on the Monitor and the status panel and which sensors each platform reports.
- **Configure and load models:** [Model selection and settings](reference/model-settings.md) covers settings profiles, resource estimates and loaded-model actions. [Server options](reference/server-options.md) explains tuning controls.
- **Use models from other applications:** [API server and model lifecycle](guides/local-api.md).
- **Chat with your own instructions and skills:** [Chat personalization](reference/personalization.md) and [chat response metrics](reference/chat-metrics.md).
- **Work in a project folder:** [Chat projects, undo and long conversations](reference/chat-projects.md) covers a folder's own instructions and skills, declining a tool call with an instruction, undoing a reply's file changes, automatic summaries, automatic chat titles, and archived and unread conversations.
- **Measure performance:** [Benchmarks](reference/benchmarks.md) and [benchmark history and sharing](reference/benchmark-sharing.md).
- **Find, back up or move your data:** [Data folder and migration](reference/migration.md).
- **Use AMD GPUs on Windows with ROCm:** [Windows ROCm runtimes](reference/windows-rocm.md).

## Policies and licenses

- [Privacy policy](policies/privacy.md)
- [Security policy](SECURITY.md)
- [License](../LICENSE) and [third-party notices](../NOTICE)
