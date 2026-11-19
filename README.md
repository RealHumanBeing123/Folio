# Folio

A Windows-first desktop library that turns a folder of documents into saved, structured reading notes. Built with Electron and React. Source documents stay in their existing locations.

## PSA: Do not take this useful tool as a way of not doing assignments in class. This is meant to be a note taking tool, not a do an assignment for you tool.

## Run the Windows build

Open `Folio-0.2.0-Windows.exe`. This is a portable Windows x64 application, so it does not require Node.js, a separate Codex installation, or Microsoft Office. The build is unsigned; Windows may identify its publisher as unknown. Close the previous Folio version first; your existing library is reused.

1. Choose **Add folder**. Supported files in subfolders are included.
2. Open **AI settings → ChatGPT · sign in → Sign in with ChatGPT**. Complete sign-in in the browser using your permitted workspace, then return to Folio. Leave **Model ID** on **Workspace default** and choose **Save provider**. No API key is required. **Use a device code** offers OpenAI's alternate sign-in flow. Other providers retain their endpoint/credential settings. **Load** discovers available models; **Test connection** makes a small model request.
3. Select a file and choose **Generate summary**, or use **Summarize files** for the currently filtered files that need summaries.
4. Read the summary on the right, add notes on the left, and mark a file with thumbs up or down. Notes and ratings save automatically.
5. For a PDF book, use **File details → Book / chapter by chapter**. EPUBs use their publisher-defined reading order by default. The chapter selector switches between saved sections.
6. Use **Export summary** to save the whole document's summary, including all completed chapters, as Markdown. Use the sun/moon controls to change theme.

An optional sample library demonstrates the interface without requiring any AI access. Its fictional article and handwritten sample summary are explicitly labeled. No example output is presented as a real model result.

## Providers

| Choice | Connection |
| --- | --- |
| ChatGPT · sign in | ChatGPT account sign-in through the official bundled OpenAI Codex App Server 0.170.0; no API key; workspace default or available Codex model |
| OpenAI API · key | Separate developer API connection; OpenAI API key; Responses-compatible model ID; `https://api.openai.com/v1` |
| Claude | Anthropic API key; Claude model ID; `https://api.anthropic.com/v1` |
| Gemini | Google AI Studio API key; Gemini model ID; Google's OpenAI-compatible endpoint |
| GitHub Copilot | Official Microsoft Copilot SDK 2.0.1 and bundled runtime; supported GitHub token or previously signed-in CLI credentials |
| Ollama | Running local server at `http://127.0.0.1:11434`; exact installed model name |
| LM Studio | Running local server at `http://127.0.0.1:1234/v1`; loaded model ID |
| Other | OpenAI-compatible Chat Completions URL, model ID, and any required API key |

ChatGPT sign-in uses OpenAI's documented Codex authentication flow, with login handled on OpenAI's website in your default browser. Your ChatGPT plan and workspace must allow Codex access. An organization disabling API keys does not necessarily disable Codex, but Folio cannot override an organization that blocks Codex or third-party access. Ask your administrator if sign-in is denied. Device-code sign-in may also be disabled by your workspace. No browser cookies or manually copied access tokens are used. This connection uses models available through Codex; it does not read ChatGPT conversation history or select every model shown on the ChatGPT website.

The other cloud choices use their supported developer interfaces. Account entitlements and API billing depend on the provider. “Copilot” specifically means GitHub Copilot, not Microsoft 365 Copilot. Model IDs are configurable and discoverable instead of hard-coded, since availability varies by account and changes over time. ChatGPT's **Workspace default** resolves to an available model before generation, and its actual ID is recorded with the cached summary.

Cloud summarization sends extracted document text to the configured provider. A local model at a loopback address processes text on your computer. Nothing is sent to AI merely by adding a folder, opening a saved summary, or starting Folio. Clicking Generate, Regenerate, Summarize files, or Test connection starts model requests. A large document or book can require multiple requests. Cancellation stops the queue; a provider may already have processed an in-flight request.

Official integration references:

- [ChatGPT/Codex authentication and workspace access](https://developers.openai.com/codex/auth)
- [OpenAI Codex App Server protocol](https://developers.openai.com/codex/app-server)
- [OpenAI text generation](https://developers.openai.com/api/docs/guides/text)
- [Claude API overview](https://platform.claude.com/docs/en/api/overview)
- [Gemini OpenAI compatibility](https://ai.google.dev/gemini-api/docs/openai)
- [Copilot SDK](https://github.com/microsoft/copilot-sdk/tree/main/nodejs)
- [Ollama chat API](https://docs.ollama.com/api/chat)

## The summary format

Every document or book section uses these eight fields:

1. Title and authors, with a contextual identification paragraph.
2. Summary, with room for important findings and limitations.
3. Main Independent Variable(s).
4. Main Dependent Variable(s).
5. Hypothesis/Propositions.
6. Methodology: qualitative, quantitative, or mixed design and how it was used.
7. Data/Evidence: types of evidence and the actual reported data.
8. Conclusions: supported conclusions, using the abstract and conclusion when available.

The prompt targets 750–950 words (roughly one to two pages, depending on layout). Validation requires 600–1,100 words and at least three sentences in every prose field, including the title context. A nonconforming response gets one repair attempt; it is not cached as a successful summary if validation still fails. Missing details must be labeled “Not reported”; unsuitable research fields must be labeled “Not applicable.” Fiction and conceptual writing must not be turned into invented experiments. This validation checks structure and length, not factual correctness; readers should verify important claims against the source.

Long sections are split into bounded passages. Every passage is read into evidence notes, which are consolidated before the final structured summary. The full book is not silently truncated to the start of the file. Completed chapters are cached individually within a resumable document result.

## Files and persistence

Supported: `.pdf`, binary `.doc`, `.docx`, `.epub`, `.txt`, `.md`, `.html`, and `.htm`. Word does not need to be installed. The app reads originals without modifying them. Symbolic links and common system/dependency folders are skipped.

The default library is in Electron's per-user application data directory, usually `%APPDATA%\Folio\library` on Windows. `FOLIO_DATA_DIR` overrides the application data root, primarily for testing. The library contains:

- `library.json`: paths, file metadata, notes, ratings, preferences, and encrypted credentials.
- `summaries/`: content-addressed JSON summaries, including partial book results.
- `Sample library/`: examples, only if requested.
- `copilot/`: Copilot runtime/session state when that provider is used. Its SDK may also maintain a platform runtime cache.
- `chatgpt/`: Folio's isolated Codex runtime configuration/state. Authentication is managed by the official runtime with `cli_auth_credentials_store="keyring"`, using the operating-system credential store. Folio does not read the user's separate Codex sign-in or API key. Auth tokens are not exposed to the interface or stored in the library index. Use **AI settings → ChatGPT · sign in → Sign out** to disconnect.

Each ChatGPT request uses an ephemeral thread, no connected environment, no shell tool, disabled web search and apps, and no tool/permission approvals. The model receives extracted text for summarization. Local chat history is not retained by these ephemeral threads; cloud retention remains governed by OpenAI and workspace policies. Signing out preserves saved summaries and notes, which remain readable without connecting to any model.

API keys are encrypted using Electron `safeStorage` and the operating-system credential store; they are never returned to the renderer. If secure credential storage is unavailable, Folio refuses to persist a key. Notes, document paths, and summaries are ordinary local JSON, not encrypted. Back up the entire library folder while the app is closed. Credentials may need re-entry when moving a backup to another computer or OS account.

Cache keys include the source SHA-256, reading mode, summary-template version, provider, endpoint, and model. Source content is rechecked at startup, on rescan, and before generation. Existing summaries remain readable when a source is missing or changed, with a status notice. Switching providers preserves existing saved summaries; use Regenerate to replace one with the selected provider. Notes and ratings are independent of the summary cache. They are associated with each absolute file path; renamed or moved files appear as new entries.

## Limits in this release

- Scanned/image-only PDFs need OCR in another tool first. No OCR engine is bundled. Images, chart content, handwritten notes, and DRM-protected ebooks are not interpreted.
- PDF chapter boundaries depend on bookmarks or recognizable chapter headings. For a book without those, numbered sections cover the text. EPUB may include front matter and appendices as separate sections; complex navigation can differ from editorial chapters.
- Limits: 100 MB per file, 10,000 supported files per selected folder, 3,000 PDF pages, eight million extracted characters, and bounded ZIP expansion. Large or malformed files fail with an actionable error.
- The scan runs at startup and on manual Rescan; this version does not watch folders continuously. There is no folder-removal or cache-management UI yet.
- Notes support up to 20,000 characters per file. Model requests time out after three minutes; transient HTTP rate/service errors get bounded retries.
- The desktop executable is unsigned. No automatic updater or installer integration is included.
- Local models must support instruction following and structured JSON well enough to satisfy the summary template. Small models can fail validation. Local inference software and model weights are not bundled.

## How good is it?
It does a decent job, what it produces is on par with what I did as the bare minimum in college while working on my master's degree. So, it's behind what I did when I was actually putting in the effort. I highly recommend looking into your AI of choice's most efficient model, and using that for speed otherwise it will take forever if it uses the most inefficient/slowest model.

## Screenshots

<img width="1920" height="1052" alt="Folio1" src="https://github.com/user-attachments/assets/3633e6d6-6423-4765-9591-75790e433e81" />

<img width="833" height="812" alt="Folio2" src="https://github.com/user-attachments/assets/185e48c3-6452-4308-a13a-79a1c1895288" />

<img width="650" height="528" alt="Folio3" src="https://github.com/user-attachments/assets/43105a10-c5a8-488c-ad3a-24c8aa23eca1" />

<img width="72" height="185" alt="folio4" src="https://github.com/user-attachments/assets/50d71aae-4d09-41b8-b5df-79f646245192" />

<img width="127" height="94" alt="folio5" src="https://github.com/user-attachments/assets/9f0d8d63-3de2-41e3-9286-60f8c4f7d5c6" />

<img width="626" height="549" alt="folio6" src="https://github.com/user-attachments/assets/7699c6dd-77c8-49c8-8428-d2102f2fa75e" />





## Develop and test

Use a recent Node.js release (22.12 or later; this build used Node 26). From the extracted source folder:

```powershell
npm ci
npm run setup
npm start
```

`npm run setup` downloads the Electron runtime. Newer npm versions may ask you to review third-party install scripts. Copilot uses its bundled native stdio runtime; Folio does not need the optional in-process FFI mode.

```powershell
npm test
npm run build
npm run test:browser
npm run test:ui
npm run package
```

`test:browser` uses installed Microsoft Edge, the actual library/extraction/provider backend, and a local mock AI server. `test:ui` exercises the same user flow in Electron and requires a normal Windows desktop session. Tests use isolated directories and synthetic documents. The legacy Word fixture is from [node-word-extractor](https://github.com/morungos/node-word-extractor/tree/develop/__tests__/data), licensed under the included MIT license.

The packaging target is a portable Windows x64 executable. Adjust `build.directories.output` in `package.json` if desired; the included source is configured to write two levels above the project into `outputs/release`. The runtime is sandboxed, Node integration is off in the renderer, and only a narrow IPC bridge is exposed. Documents are parsed in worker threads with a memory limit; document text is never rendered as executable HTML.

Validation performed for this release: 26 core tests passed; the production renderer passed browser workflow checks with zero renderer errors; source/build dependency audit reported zero known vulnerabilities. The bundled OpenAI runtime initialized successfully and returned signed-out account status without credentials; the bundled Copilot runtime was previously verified to start. The ChatGPT protocol tests cover login races, cancellation, sign-out, model selection, final-answer extraction, runtime failure, credential isolation, and permission denial. Browser checks use the actual ChatGPT adapter with a simulated App Server and cover login/status controls, model discovery, DOCX summarization, and reading saved summaries after sign-out and restart. Existing folder, notes, ratings, search, themes, PDF/EPUB, export, cache, OCR-error, and minimum-width checks also pass.

Native Electron end-to-end launch could not be verified in the build environment because its Windows application sandbox rejected the runtime directory, before the app window was created. The shipped app retains its normal renderer sandbox. Live ChatGPT/organization sign-in, cloud requests, Copilot account authentication, OS credential storage in a normal user session, and actual local-model summary quality remain unverified because no provider credentials or local inference server were supplied. Mock model responses test the transport and workflow, not summarization accuracy. Your first ChatGPT sign-in confirms whether your workspace permits this connection.

## Source layout

- `src/`: React interface and themes.
- `desktop/`: Electron lifecycle, restricted IPC, OS credential encryption, native dialogs, and sample library.
- `core/`: extraction, persistence, provider adapters, summary validation, and cancellable/resumable generation.
- `tests/`: parser fixtures, core tests, desktop/browser integration tests, and test-only HTTP bridge.
- `assets/`: vector app icon and Windows icon.

Folio does not require a hosted service or upload library contents to a Folio server.
