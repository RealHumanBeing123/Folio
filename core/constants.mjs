export const TEMPLATE_VERSION = 'research-v1';
export const EXTENSIONS = new Set(['.pdf', '.doc', '.docx', '.epub', '.txt', '.md', '.html', '.htm']);
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
export const FIELDS = [
  ['titleContext', 'Title & authors'], ['summary', 'Summary'],
  ['independentVariables', 'Main Independent Variable(s)'],
  ['dependentVariables', 'Main Dependent Variable(s)'],
  ['hypotheses', 'Hypothesis/Propositions'], ['methodology', 'Methodology'],
  ['dataEvidence', 'Data/Evidence'], ['conclusions', 'Conclusions'],
];
export const PROVIDERS = [
  { id: 'chatgpt', name: 'ChatGPT · sign in', kind: 'chatgpt', baseUrl: '', model: 'auto', hint: 'Use your ChatGPT account through the official Codex connection. No API key is needed. Your workspace must allow Codex access.' },
  { id: 'openai', name: 'OpenAI API · key', kind: 'openai', baseUrl: 'https://api.openai.com/v1', model: '', hint: 'Developer API connection. Requires an OpenAI API key; choose ChatGPT sign-in to use your account instead.' },
  { id: 'claude', name: 'Claude', kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: '', hint: 'Use an Anthropic API key and your Claude model ID.' },
  { id: 'gemini', name: 'Gemini', kind: 'compatible', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: '', hint: 'Use a Google AI Studio API key and your Gemini model ID.' },
  { id: 'copilot', name: 'GitHub Copilot', kind: 'copilot', baseUrl: '', model: '', hint: 'Uses GitHub Copilot SDK. Sign in with Copilot CLI or supply a supported GitHub token with Copilot access.' },
  { id: 'ollama', name: 'Ollama · local', kind: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: '', hint: 'Run Ollama, pull a model, and enter its exact name. Document text stays local with a loopback endpoint.' },
  { id: 'lmstudio', name: 'LM Studio · local', kind: 'compatible', baseUrl: 'http://127.0.0.1:1234/v1', model: '', hint: 'Start the LM Studio local server and enter the loaded model ID.' },
  { id: 'custom', name: 'Other / OpenAI-compatible', kind: 'compatible', baseUrl: '', model: '', hint: 'Connect another provider with an OpenAI-compatible Chat Completions endpoint.' },
];
