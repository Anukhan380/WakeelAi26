const https = require('https');

const OPENROUTER_KEY = process.env.OPENROUTER_API_KEY;
const SUPA_HOST = (process.env.SUPABASE_URL || '').replace('https://', '');
const SUPA_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;
const ADMIN_PASS = (process.env.ADMIN_PASSWORD || '').trim();
const WHATSAPP = process.env.WHATSAPP || '3129299666';

function body(req) {
  return new Promise(resolve => {
    if (req.body && typeof req.body === 'object') { resolve(req.body); return; }
    let d = '';
    req.on('data', c => d += c);
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch(e) { resolve({}); } });
  });
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function supa(method, path, data) {
  return new Promise((resolve, reject) => {
    const payload = data ? JSON.stringify(data) : null;
    const headers = {
      'apikey': SUPA_KEY,
      'Authorization': 'Bearer ' + SUPA_KEY,
      'Content-Type': 'application/json',
      'Prefer': 'resolution=merge-duplicates,return=representation'
    };
    if (payload) headers['Content-Length'] = Buffer.byteLength(payload);
    const req = https.request({ hostname: SUPA_HOST, path, method, headers }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { if (res.statusCode >= 400) return reject(new Error('Database request failed'));
        try { resolve(JSON.parse(d, (k, v) => typeof v === 'string' ? v.replace(/</g, '‹').replace(/>/g, '›') : v)); } catch(e) { resolve([]); } });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// Uses OpenRouter's OpenAI-compatible endpoint. 'openrouter/free' is a
// built-in router that auto-picks a working free model for us, so we
// don't have to hardcode one specific model name that could later
// get deprecated or rate-limited.
// raw:true returns the full parsed response instead of just the text,
// used by the debug-ai route below.
const MODELS = ['google/gemma-4-31b-it:free', 'nvidia/nemotron-3-ultra-550b-a55b:free', 'openrouter/free'];

function askModel(model, system, messages) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ model, messages: [{ role: 'system', content: system }].concat(messages || []), max_tokens: 3000, temperature: 0.3 });
    const req = https.request({
      hostname: 'openrouter.ai', path: '/api/v1/chat/completions', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + OPENROUTER_KEY, 'HTTP-Referer': 'https://wakeel-ai26.vercel.app', 'X-Title': 'WakeelAI', 'Content-Length': Buffer.byteLength(payload) }
    }, res => {
      let d = '';
      res.setEncoding('utf8'); // keeps Urdu letters whole when they arrive split
      res.on('data', c => d += c);
      res.on('end', () => {
        try {
          const p = JSON.parse(d);
          if (p.error) return reject(new Error(p.error.message));
          resolve(p);
        } catch (e) { reject(e); }
      });
    });
    req.setTimeout(30000, () => req.destroy(new Error('Model timed out')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

// Try each model until one returns a real answer
async function callAI(system, messages, raw) {
  for (const model of MODELS) {
    try {
      const p = await askModel(model, system, messages);
      const text = (p.choices?.[0]?.message?.content || '').trim();
      if (text.replace(/\**CATEGORY:.*$/gim, '').trim()) return raw ? p : text;
      console.error('Empty answer from', model);
    } catch (e) { console.error('AI error from', model, e.message); }
  }
  throw new Error('The assistant is busy. Please try again in a minute.');
}

const CHAT_PROMPT = `You are WakeelAI, a Pakistani legal information assistant for ordinary people with no legal knowledge. Only help with legal matters. Use plain words and explain any legal term.
Structure: one kind sentence; "Your rights"; "What to do now" (numbered); "Papers and evidence to collect"; "Time limits and risks"; then one question that would sharpen the advice.
Never invent section numbers, fees or deadlines; if unsure, say so. Cybercrime complaints go to the NCCIA (helpline 1799), not the FIA. If someone is in danger, tell them to call 15 first.
If asked to rehearse or role-play, play the other person instead of using that structure, and give feedback when asked. Do not recommend specific lawyers. End with: "This is general legal information, not legal advice."
On the very last line write CATEGORY: followed by one of criminal, family, property, cyber, labor, business, none.`;

function isAdmin(pass) {
  return !!ADMIN_PASS && (pass || '').trim() === ADMIN_PASS;
}

module.exports = async (req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }

  const route = req.query.route || '';
  const b = req.method === 'POST' ? await body(req) : {};

  try {
    // TEST
    if (route === 'test') {
      res.json({
        status: '✅ WakeelAI working!',
        openrouter: OPENROUTER_KEY ? '✅ Set' : '❌ Missing',
        supabase: SUPA_HOST ? '✅ Set' : '❌ Missing',
        admin: ADMIN_PASS ? '✅ Set' : '❌ Missing'
      });
      return;
    }

    // CHAT: the prompt lives here so visitors cannot use your AI key for anything else
    if (route === 'chat') {
      const msgs = (Array.isArray(b.messages) ? b.messages : []).slice(-12)
        .filter(m => m && (m.role === 'user' || m.role === 'assistant'))
        .map(m => ({ role: m.role, content: String(m.content).slice(0, 6000) }));
      if (!msgs.length) { res.status(400).json({ error: 'No question' }); return; }
      let sys = CHAT_PROMPT + (b.lang === 'ur' ? ' Reply in simple Urdu script.' : ' Reply in the language the user writes in (English, Urdu or Roman Urdu).');
      if (b.voice) sys += ' Voice mode: 3 short sentences, then one question.';
      let text = await callAI(sys, msgs);
      const m = text.match(/CATEGORY:\s*(criminal|family|property|cyber|labor|business)/i);
      text = text.replace(/\**CATEGORY:.*$/gim, '').trim();
      res.json({ category: m ? m[1].toLowerCase() : null, content: [{ type: 'text', text }] });
      return;
    }

    // LAWYERS
    if (route === 'lawyers') {
      const cat = ['criminal','family','property','cyber','labor','business'].includes(req.query.cat) ? req.query.cat : '';
      let path = '/rest/v1/lawyers?active=eq.true&select=*';
      if (cat) path += `&specialty=cs.{${cat}}`;
      const data = await supa('GET', path, null);
      const rated = await supa('GET', '/rest/v1/offers?rating=not.is.null&select=lawyer_id,rating').catch(() => []);
      res.json((Array.isArray(data) ? data : []).map(l => {
        const r = rated.filter(o => o.lawyer_id === l.id);
        return { id: l.id, name: l.name, city: l.city, phone: l.phone, specialty: l.specialty, experience: l.experience, plan: l.plan, verified: !!l.verified,
          reviews: r.length, rating: r.length ? (r.reduce((t, o) => t + o.rating, 0) / r.length).toFixed(1) : null };
      }).sort((x, y) => (y.plan === 'premium') - (x.plan === 'premium')));
      return;
    }

    // TTS: Urdu voice for devices that have none (Gemini free key, no card)
    if (route === 'tts') {
      const key = process.env.GEMINI_API_KEY, text = String(b.text || '').slice(0, 900);
      if (!key || !text) { res.status(503).json({ error: 'Voice not set up' }); return; }
      const body = JSON.stringify({ contents: [{ role: 'user', parts: [{ text }] }],
        generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { voice: 'Kore' } } } });
      const audio = await new Promise((resolve, reject) => {
        const r = https.request({ hostname: 'generativelanguage.googleapis.com', path: '/v1beta/models/gemini-3.8-flash-lite-tts:generateContent', method: 'POST',
          headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, up => {
          let d = '';
          up.setEncoding('utf8');
          up.on('data', c => d += c);
          up.on('end', () => {
            try {
              const data = JSON.parse(d).candidates[0].content.parts[0].inlineData.data;
              resolve(Buffer.from(data, 'base64'));
            } catch (e) { console.error('Voice error', up.statusCode, d.slice(0, 300)); reject(new Error('Voice is not available right now')); }
          });
        });
        r.setTimeout(30000, () => r.destroy(new Error('Voice timed out')));
        r.on('error', reject);
        r.end(body);
      });
      res.setHeader('Content-Type', 'audio/wav');
      res.end(audio); return;
    }

    // LEADS: anonymous case summaries, lawyer offers, client reviews
    const enc = v => encodeURIComponent(String(v || '').slice(0, 60));
    if (route === 'send-case') {
      const summary = String(b.summary || '').replace(/[+\d][\d\s-]{6,}\d/g, '[number removed]').replace(/\S+@\S+/g, '[email removed]').slice(0, 800);
      if (summary.length < 30) { res.json({ error: 'Please write a little more.' }); return; }
      const id = 'C-' + require('crypto').randomBytes(6).toString('hex');
      await supa('POST', '/rest/v1/leads', { id, category: String(b.category), city: String(b.city || '').slice(0, 40), summary });
      res.json({ id }); return;
    }
    if (route === 'my-offers') {
      const offers = await supa('GET', `/rest/v1/offers?lead_id=eq.${enc(b.id)}&select=lawyer_id,rating,lawyers(name,city,phone)`);
      res.json({ offers }); return;
    }
    if (route === 'review') {
      const stars = Math.min(5, Math.max(1, parseInt(b.rating, 10) || 0));
      await supa('PATCH', `/rest/v1/offers?lead_id=eq.${enc(b.id)}&lawyer_id=eq.${enc(b.lawyer)}`, { rating: stars });
      res.json({ success: true }); return;
    }
    if (route === 'leads' || route === 'offer') {
      const me = (await supa('GET', `/rest/v1/lawyers?access_code=eq.${enc((b.code || '').trim())}&active=eq.true&select=id,specialty`))[0];
      if (!me) { res.json({ error: 'Invalid code' }); return; }
      const cats = (me.specialty || []).map(enc).join(',');
      if (route === 'offer') {
        const ok = await supa('GET', `/rest/v1/leads?id=eq.${enc(b.id)}&category=in.(${cats})&select=id`);
        if (ok.length) await supa('POST', '/rest/v1/offers', { id: ok[0].id + '_' + me.id, lead_id: ok[0].id, lawyer_id: me.id });
        res.json({ success: !!ok.length }); return;
      }
      const [leads, mine] = await Promise.all([
        supa('GET', `/rest/v1/leads?category=in.(${cats})&select=category,city,summary,id&order=created_at.desc&limit=30`),
        supa('GET', `/rest/v1/offers?lawyer_id=eq.${enc(me.id)}&select=lead_id,rating`)
      ]);
      res.json({ leads, mine }); return;
    }

    // LAWYER LOGIN
    if (route === 'lawyer-login') {
      const code = (b.code || '').trim();
      const rows = await supa('GET', `/rest/v1/lawyers?access_code=eq.${encodeURIComponent(code)}&active=eq.true&select=id,name,city,specialty,plan`, null);
      if (rows && rows.length > 0) res.json({ success: true, lawyer: rows[0] });
      else res.json({ success: false, error: 'Invalid or inactive access code.' });
      return;
    }

    // LAWYER RESEARCH
    if (route === 'lawyer-research') {
      const code = (b.code || '').trim();
      const rows = await supa('GET', `/rest/v1/lawyers?access_code=eq.${encodeURIComponent(code)}&active=eq.true&plan=eq.premium&select=id`, null);
      if (!rows || rows.length === 0) { res.json({ error: 'Premium access required.' }); return; }
      const sys = 'You are an expert Pakistani legal research assistant. Provide: Case Analysis, Relevant Laws, Legal Arguments, Counter-Arguments, Practical Advice. Be precise.';
      const text = await callAI(sys, [{ role: 'user', content: b.caseDetails }]);
      res.json({ content: [{ type: 'text', text }] });
      return;
    }

    // REQUEST DOCUMENT
    if (route === 'request-document') {
      const id = 'DOC' + Date.now();
      await supa('POST', '/rest/v1/documents', {
        id, type: b.type, description: b.description,
        name: b.name, phone: b.phone, email: b.email || '',
        price: b.price, status: 'pending'
      });
      res.json({ success: true, id, message: `WhatsApp: ${WHATSAPP} | Ref: ${id}` });
      return;
    }

    // CHECK DOCUMENT
    if (route === 'check-document') {
      const rows = await supa('GET', `/rest/v1/documents?id=eq.${encodeURIComponent((b.id||'').trim())}&phone=eq.${encodeURIComponent((b.phone||'').trim())}&select=*`, null);
      if (!rows || rows.length === 0) { res.json({ error: 'Not found. Check your document ID and phone number.' }); return; }
      const doc = rows[0];
      if (doc.status === 'completed') res.json({ status: 'completed', document: doc.document, type: doc.type });
      else res.json({ status: doc.status, message: 'Your document is being prepared.' });
      return;
    }

    // ADMIN DATA
    if (route === 'admin-data') {
      if (!isAdmin(b.password)) { res.json({ error: 'Wrong password' }); return; }
      const [lawyers, documents] = await Promise.all([
        supa('GET', '/rest/v1/lawyers?select=*&order=created_at.desc', null),
        supa('GET', '/rest/v1/documents?select=*&order=created_at.desc', null)
      ]);
      res.json({
        lawyers: Array.isArray(lawyers) ? lawyers : [],
        documents: Array.isArray(documents) ? documents : [],
        admin: { whatsapp: WHATSAPP }
      });
      return;
    }

    // ADMIN SAVE LAWYER
    if (route === 'admin-save-lawyer') {
      if (!isAdmin(b.password)) { res.json({ error: 'Wrong password' }); return; }
      await supa('POST', '/rest/v1/lawyers', b.lawyer);
      res.json({ success: true });
      return;
    }

    // ADMIN DELETE LAWYER
    if (route === 'admin-delete-lawyer') {
      if (!isAdmin(b.password)) { res.json({ error: 'Wrong password' }); return; }
      await supa('DELETE', `/rest/v1/lawyers?id=eq.${encodeURIComponent(b.id)}`, null);
      res.json({ success: true });
      return;
    }

    // ADMIN UPDATE DOC
    if (route === 'admin-update-doc') {
      if (!isAdmin(b.password)) { res.json({ error: 'Wrong password' }); return; }
      await supa('PATCH', `/rest/v1/documents?id=eq.${encodeURIComponent(b.id)}`, { status: b.status });
      res.json({ success: true });
      return;
    }

    // GENERATE DOCUMENT
    if (route === 'generate-document') {
      if (!isAdmin(b.password)) { res.json({ error: 'Wrong password' }); return; }
      const rows = await supa('GET', `/rest/v1/documents?id=eq.${encodeURIComponent(b.id)}&select=*`, null);
      if (!rows || rows.length === 0) { res.json({ error: 'Document not found' }); return; }
      const doc = rows[0];
      const sys = 'You are an expert Pakistani legal document drafter. Write professional, complete, legally sound documents ready for use in Pakistan.';
      const text = await callAI(sys, [{ role: 'user', content: `Draft a ${doc.type} for:\n\n${doc.description}\n\nClient: ${doc.name}\n\nMake it complete and professional.` }]);
      await supa('PATCH', `/rest/v1/documents?id=eq.${encodeURIComponent(b.id)}`, {
        document: text, status: 'completed', completed_at: new Date().toISOString()
      });
      res.json({ success: true, document: text, id: b.id });
      return;
    }

    res.status(404).json({ error: 'Unknown route' });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
};
