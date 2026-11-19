import React, { useEffect, useRef, useState } from 'react';
import { Check, HardDrive, LoaderCircle, LogIn, LogOut, RefreshCw, ShieldCheck, Plug, X, ExternalLink } from 'lucide-react';
import { PROVIDERS } from '../core/constants.mjs';

const api = window.folio;
const cleanError = error => error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
const localEndpoint = p => { try { return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(p.baseUrl).hostname); } catch { return false; } };

export default function Settings({ state, close, onSaved }) {
  const [selected, setSelected] = useState(state.settings.activeProvider);
  const [draft, setDraft] = useState({ ...state.settings.providers[selected], apiKey: '' });
  const [models, setModels] = useState([]), [busy, setBusy] = useState(''), [message, setMessage] = useState('');
  const [account, setAccount] = useState(null);
  const dialog = useRef(null), mounted = useRef(true);
  useEffect(() => { mounted.current = true; dialog.current.showModal(); return () => { mounted.current = false; dialog.current?.close(); }; }, []);
  useEffect(() => api.onChatgptUpdate(setAccount), []);
  useEffect(() => {
    if (selected !== 'chatgpt') return;
    let valid = true;
    api.chatgptStatus().then(value => { if (valid) setAccount(value); }).catch(error => { if (valid) { setAccount({ signedIn: false }); setMessage(cleanError(error)); } });
    return () => { valid = false; };
  }, [selected]);
  const choose = id => { setSelected(id); setDraft({ ...state.settings.providers[id], apiKey: '' }); setModels([]); setMessage(''); };
  const run = async (name, fn) => { setBusy(name); setMessage(''); try { await fn(); } catch (error) { if (mounted.current) setMessage(cleanError(error)); } finally { if (mounted.current) setBusy(''); } };
  const chatgpt = draft.kind === 'chatgpt', connected = account?.signedIn && account.available !== false;
  const authBusy = !!busy || state.job?.running || !account;
  const unavailable = !!busy || (chatgpt && (!connected || account?.pending));
  const loadModels = () => run('models', async () => { const options = await api.models(draft); setModels(options); setMessage(options.length ? `${options.length} models found. Choose one in the Model ID field.` : 'No models returned. Check your account access.'); });
  return <dialog ref={dialog} className="settings-dialog" onCancel={close} aria-labelledby="settings-title">
    <div className="modal-header"><div><span className="eyebrow">MAKE IT YOURS</span><h2 id="settings-title">Your AI, your choice.</h2><p>Connect a provider to start making sense of your files.</p></div><button className="icon-button" aria-label="Close AI settings" onClick={close}><X size={20}/></button></div>
    <div className="settings-layout">
      <nav className="provider-list" aria-label="AI providers">{PROVIDERS.map(p => <button key={p.id} className={selected === p.id ? 'selected' : ''} onClick={() => choose(p.id)} disabled={!!busy}><span className={`provider-mark ${p.id}`}>{['ollama', 'lmstudio'].includes(p.id) ? <HardDrive size={16}/> : p.id === 'copilot' ? '⌘' : p.name[0]}</span>{p.name}{selected === p.id && <Check size={15}/>}</button>)}</nav>
      <div className="provider-form"><h3>{draft.name}</h3><p className="muted">{draft.hint}</p>
        {chatgpt ? <section className={`account-card ${connected ? 'connected' : ''}`} aria-label="ChatGPT account">
          <div className="account-heading"><span className={connected ? 'green-dot' : 'neutral-dot'}/><strong>{!account ? 'Checking account…' : account.pending ? 'Waiting for sign-in' : connected ? 'Connected to ChatGPT' : 'Connect your account'}</strong></div>
          {connected && <p className="account-identity">{account.email}<small>{[account.workspaceName, account.planType].filter(Boolean).join(' · ')}</small></p>}
          <p role="status">{account?.message || 'Checking your saved ChatGPT sign-in.'}</p>
          {account?.pending ? <>
            {account.userCode && <div className="device-code"><span>Enter this code on OpenAI’s sign-in page</span><strong>{account.userCode}</strong><small>Keep this code private. Only enter it on the page Folio opened.</small></div>}
            <div className="account-actions"><button className="button secondary small" disabled={!!busy} onClick={() => run('reopen', () => api.chatgptReopenLogin())}><ExternalLink size={14}/>Reopen sign-in</button><button className="text-button" disabled={!!busy} onClick={() => run('cancel', async () => setAccount(await api.chatgptCancelLogin()))}>Cancel sign-in</button></div>
          </> : connected ? <div className="account-actions"><button className="button secondary small" disabled={authBusy} onClick={() => run('logout', async () => { setAccount(await api.chatgptSignOut()); setModels([]); })}><LogOut size={14}/>Sign out</button><button className="text-button" disabled={!!busy} onClick={() => run('status', async () => setAccount(await api.chatgptStatus()))}>Refresh status</button></div> : <div className="account-actions"><button className="button primary" disabled={authBusy} onClick={() => run('login', async () => setAccount(await api.chatgptSignIn('browser')))}>{busy === 'login' ? <LoaderCircle size={16} className="spin"/> : <LogIn size={16}/>}Sign in with ChatGPT</button><button className="text-button" disabled={authBusy} onClick={() => run('device', async () => setAccount(await api.chatgptSignIn('device')))}>Use a device code</button></div>}
        </section> : <>
          {draft.kind !== 'copilot' && <label>API base URL<input value={draft.baseUrl} onChange={e => setDraft({ ...draft, baseUrl: e.target.value })} placeholder="https://api.example.com/v1"/></label>}
          <label>{draft.kind === 'copilot' ? 'GitHub token (optional with CLI sign-in)' : 'API key (optional for local models)'}<input type="password" autoComplete="off" value={draft.apiKey} placeholder={draft.hasKey && !draft.clearKey ? 'Saved securely · enter to replace' : 'Enter your credential'} onChange={e => setDraft({ ...draft, apiKey: e.target.value, clearKey: false })}/></label>
          {draft.hasKey && <label className="check-label"><input type="checkbox" checked={!!draft.clearKey} onChange={e => setDraft({ ...draft, clearKey: e.target.checked, apiKey: '' })}/>Remove saved credential</label>}
        </>}
        <label>Model ID<div className="model-input">{chatgpt ? <select aria-label="Model ID" value={draft.model || 'auto'} onChange={e => setDraft({ ...draft, model: e.target.value })}><option value="auto">Workspace default</option>{[...new Set([draft.model, ...models])].filter(m => m && m !== 'auto').map(m => <option key={m} value={m}>{m}</option>)}</select> : <input aria-label="Model ID" list="provider-models" value={draft.model} placeholder={selected === 'ollama' ? 'Name of your installed model' : 'Choose or enter a model ID'} onChange={e => setDraft({ ...draft, model: e.target.value })}/>}<button className="button secondary" disabled={unavailable} onClick={loadModels}>{busy === 'models' ? <LoaderCircle size={15} className="spin"/> : <RefreshCw size={15}/>}Load</button></div>{!chatgpt && <datalist id="provider-models">{models.map(m => <option key={m} value={m}/>)}</datalist>}</label>
        <div className="privacy-note"><ShieldCheck size={19}/><p>{chatgpt ? 'Document text is sent using your ChatGPT account. Your workspace permissions and usage limits apply. OpenAI manages sign-in through your operating system’s credential store.' : localEndpoint(draft) ? 'This endpoint is on your computer. Document text is processed by your local model.' : 'When you summarize, document text is sent to this provider. Its account access, usage limits, and charges apply.'}<br/>Summaries and notes are saved locally.</p></div>
        {message && <div className="connection-message" role="status">{message}</div>}
        <p className="tiny">{chatgpt ? 'Connects through OpenAI’s Codex service using your ChatGPT account. If your organization disables Codex, your administrator must enable it. No API key is required.' : 'API providers need their own credentials. Choose ChatGPT · sign in to use a ChatGPT account. Copilot here means GitHub Copilot.'}</p>
      </div>
    </div>
    <div className="modal-footer"><button className="button secondary" disabled={unavailable} onClick={() => run('test', async () => { const result = await api.testProvider(draft); setMessage(result.message); })}>{busy === 'test' ? <LoaderCircle size={16} className="spin"/> : <Plug size={16}/>}Test connection</button><button className="button primary" disabled={unavailable} onClick={() => run('save', async () => { onSaved(await api.settings({ provider: draft })); close(); })}>{busy === 'save' ? <LoaderCircle size={16} className="spin"/> : <Check size={16}/>}Save provider</button></div>
  </dialog>;
}
