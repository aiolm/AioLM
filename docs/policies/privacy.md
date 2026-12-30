# Privacy policy

Last updated: 2026-12-30

AioLM is a local-first desktop application for Windows, macOS and Linux. It checks public GitHub release metadata at desktop startup to notify users of application updates. Other network operations occur when using the corresponding features described below.

## Data collection

The current application does not include telemetry, advertising, analytics, crash-reporting, or background usage tracking. It does not send a usage profile or diagnostic report to the aiolm maintainers.

The application can store application settings, chat threads, model metadata, runtime files, downloaded models, and local diagnostics on the user’s computer. These are created or managed as a result of the user’s actions and remain under the user’s control.

## Network requests

The following network requests can occur:

- GitHub API, GitHub release assets, and commit archives for runtime discovery, release metadata, and explicitly requested pull-request builds.
- Hugging Face API and model files when the user searches Discover or downloads a selected model/projector.
- One account check request to `huggingface.co` with the saved Hugging Face access token when the user presses **Check** for the token in Settings. Saving a token sends no request.
- A local or remote LLM endpoint selected by the user for chat, embeddings, model lists, or compatible API features. The endpoint receives the request data required to perform that operation.
- Chat requests include available user AGENTS.md instructions and the text of skills selected by the user or read by the model. These files remain on the user's computer; their loaded text is sent to the selected chat endpoint as request context. See [chat personalization](../reference/personalization.md).
- Web pages the model reads in Chat while the user has **Web access** turned on in the + menu. It is off by default. Each page request goes from the user's computer directly to that website.
- Search terms sent to the official API of the search provider the user chose, Brave Search or Tavily, with the user's own API key. Without a provider and key the model cannot search. The provider handles search terms under its own policy. Brave keeps search logs for up to 90 days. Tavily's terms let Tavily and its AI providers keep search terms and results and use them to train AI models.
- User-configured MCP servers and developer gateways. These are third-party programs or endpoints and should be trusted and reviewed by the user.
- GitHub release metadata and assets when the user runs `install.ps1` or `install.sh` to install or verify a release.
- The AioLM benchmark website (`https://aiolm.vercel.app`, unless the build selects another service) when the user publishes a benchmark result, opens shared-result management, browses public benchmarks or creates a profile from a public result. Published results contain measurements, model, runtime and hardware details and the user's description, without local file paths or device identifiers. See [benchmark history and sharing](../reference/benchmark-sharing.md).
- One GitHub release metadata check at desktop startup, and additional checks requested in **Settings → General → Application updates**. The request identifies the app version in its User-Agent and sends normal network metadata, without local settings, models or conversations. Installer assets and checksums are downloaded only after the user confirms an update; **Open release page** opens the public release page in the user's browser.

AioLM does not silently upload local models, documents, chat history, prompts, or settings to the project maintainer. A user-selected remote endpoint or third-party service may process data sent to it; users should review that service’s privacy policy and terms.

## Credentials and local services

Credentials for a user-configured endpoint are used for that endpoint request and are not sent to aiolm maintainers. Search provider API keys are kept in the operating system's credential store and sent only to that provider. Benchmark owner keys are kept in the operating system's credential store and sent only to the configured benchmark service to manage the user's own published results. The desktop-managed server binds to the local loopback interface and uses a per-start local bearer token; users must not expose or forward that endpoint. See [SECURITY.md](../SECURITY.md).

## Third-party services

During an update check or a user-requested network operation, the relevant provider may receive normal connection and request metadata under its own policies:

- [GitHub Privacy Statement](https://docs.github.com/en/site-policy/privacy-policies/github-privacy-statement)
- [Hugging Face Privacy Policy](https://huggingface.co/privacy)
- [Brave Search API Privacy Notice](https://api-dashboard.search.brave.com/privacy-policy)
- [Tavily Privacy Policy](https://www.tavily.com/privacy) and [Platform Terms of Service](https://www.tavily.com/terms)
- The privacy policy of any user-configured LLM, MCP, proxy, or gateway service

## Changes and contact

Material changes to this policy will be announced in the repository and reflected in the “Last updated” date. For privacy or security questions, contact the maintainer privately through the instructions in [SECURITY.md](../SECURITY.md).
