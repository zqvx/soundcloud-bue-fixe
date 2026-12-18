// ==UserScript==
// @name         SoundCloud - Follow-back, Unfollow, Histórico, Mútuos, Download e Playlists
// @namespace    cozyfeka.roninxan.soundcloud.followback
// @version      2.27.4
// @description  Follow-back checker (só no teu perfil), unfollow em massa, histórico persistente de quem começou/deixou de te seguir (com botão de limpar), amigos em comum (só na página de perfil, nunca no feed), download de banners de perfil (nas listas do painel E diretamente no cabeçalho de qualquer perfil), botão de download nativo na action bar da faixa, botões de download da capa e da faixa atual diretamente no mini-player, Varispeed com fader vertical arrastável, valor exato editável por teclado, atalhos de setas, e presets (Speed up, Nightcore, Slowed, Daycore), botão de baixar a capa em cada faixa e download em massa de álbuns/playlists (tanto teus como de outras pessoas) — tudo num único .zip, sem confirmar ficheiro a ficheiro
// @author       cozyfeka, roninxan
// @match        https://soundcloud.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_cookie
// @connect      soundcloud.com
// @connect      api-v2.soundcloud.com
// @connect      a-v2.sndcdn.com
// @connect      cf-media.sndcdn.com
// @connect      sndcdn.com
// @connect      youtube.com
// @connect      www.youtube.com
// @connect      googlevideo.com
// @connect      audius.co
// @connect      *.audius.co
// @connect      archive.org
// @connect      www.klickaud.org
// @connect      dl.klickaud.org
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  // Captura o fetch NATIVO do browser ANTES de o site o patchar. A
  // SoundCloud substitui window.fetch pelo wrapper do seu API client, que
  // altera o body dos pedidos (daí a API responder "Unable to parse JSON"
  // nos POST/PUT feitos com o fetch patched). Com o nativo, o body chega
  // intacto e os cookies/headers do browser vão incluídos.
  const NATIVE_FETCH = (
    (typeof window !== 'undefined' && window.fetch && window.fetch.bind && window.fetch.bind(window))
    || ((...a) => fetch(...a))
  );

  // Captura também a classe XMLHttpRequest NATIVA (a página/anti-bot patcha
  // o window.XMLHttpRequest e o wrapper corrompe o body no send() — daí o
  // "Unable to parse JSON" em pedidos com body). Com a classe original, o
  // body chega intacto ao servidor.
  //
  // Como o patch pode acontecer MUITO cedo (antes do document-start), a
  // forma fiável de obter APIs nativas é criar um IFRAME LIMPO: o
  // contentWindow de um iframe recém-criado tem os construtores originais
  // do browser (não patched). Fallback para window.* se o iframe falhar.
  // IFRAME LIMPO mantido VIVO — captura LAZY (não no document-start!):
  // nessa altura <html> ainda não existe e document.documentElement é null,
  // por isso o appendChild falha e caíamos no XHR/fetch PATCHED (o wrapper
  // do site engole o body → "Unable to parse JSON"). Só criamos o iframe
  // na primeira escrita, quando o DOM já existe, com retry até estar pronto.
  let _nativeApis = null;
  function ensureNativeApis() {
    if (_nativeApis && (_nativeApis.xhr || _nativeApis.done)) return _nativeApis;
    try {
      if (!document.documentElement) {
        // DOM ainda não pronto — tenta outra vez daqui a pouco
        _nativeApis = { pending: true, retry: () => { _nativeApis = null; ensureNativeApis(); } };
        setTimeout(() => { if (_nativeApis && _nativeApis.pending) { _nativeApis = null; ensureNativeApis(); } }, 250);
        return _nativeApis;
      }
      const f = document.createElement('iframe');
      f.style.display = 'none';
      f.setAttribute('aria-hidden', 'true');
      f.setAttribute('tabindex', '-1');
      f.setAttribute('sandbox', 'allow-scripts allow-same-origin'); // mesma origem → cookies OK
      document.documentElement.appendChild(f);
      const win = f.contentWindow;
      const xhr = win && win.XMLHttpRequest ? win.XMLHttpRequest : null;
      const fetchFn = win && typeof win.fetch === 'function' ? win.fetch.bind(win) : null;
      // se por algum motivo falhou, marca para retry na próxima chamada
      _nativeApis = { xhr, fetch: fetchFn, iframe: f, done: true };
      return _nativeApis;
    } catch (e) {
      _nativeApis = { xhr: null, fetch: null, done: true };
      return _nativeApis;
    }
  }

  // Garante nativos e devolve o XHR; nunca null (último recurso: window).
  function getNativeXhr() {
    const a = ensureNativeApis();
    return (a && a.xhr) || ((typeof window !== 'undefined' && window.XMLHttpRequest) || XMLHttpRequest);
  }
  function getNativeFetch() {
    const a = ensureNativeApis();
    return (a && a.fetch) || NATIVE_FETCH;
  }

  const CLIENT_ID_KEY = 'sc_followback_client_id';
  const USER_ID_KEY = 'sc_followback_user_id';
  const MY_USERNAME_KEY = 'sc_followback_username';
  const HISTORY_KEY = 'sc_fb_history';
  const FOLLOWING_CACHE_KEY = 'sc_fb_following_cache';
  const RATE_VALUE_KEY = 'sc_fb_rate_value';
  const PITCH_LOCK_KEY = 'sc_fb_pitch_lock';

  // Valor usado pela versão antiga quando a identificação falhava. Nunca o
  // reutilizar: poderia mostrar follower/following de outra conta.
  const LEGACY_FALLBACK_USER_ID = '528034887';
  const FOLLOWING_CACHE_MAX_AGE_MS = 6 * 60 * 60 * 1000; // 6 horas
  const MAX_HISTORY_SNAPSHOTS = 15;
  const MAX_MUTUAL_PAGES = 15; // evita martelar a API em perfis com dezenas de milhares de seguidores

  // Paths reservados da SoundCloud que não são perfis de utilizador
  const RESERVED_PATHS = new Set([
    'you', 'discover', 'search', 'upload', 'stream', 'charts', 'stations',
    'settings', 'notifications', 'messages', 'backstage', 'pro', 'jobs',
    'download', 'mobile', 'creators', 'terms-of-use', 'pages', 'imprint',
    'siteclosure', 'community-guidelines', 'legal', 'help', 'tags', 'groups',
    // Feed e áreas de navegação: nunca são perfis de utilizador.
    'home', 'feed', 'library', 'people', 'directory',
  ]);

  // Sub-páginas de perfil que parecem faixas (2 segmentos: /user/followers)
  // mas não são. Só usamos estas em URLs de FAIXA, por isso rejeitamo-las.
  const PROFILE_SUBPAGES = new Set([
    'followers', 'following', 'tracks', 'albums', 'sets', 'reposts', 'likes',
    'comments', 'popular-tracks', 'stations', 'playlists', 'favorites', 'library',
  ]);

  // Valida se um par (user, slug) parece mesmo uma faixa individual.
  function isTrackPath(user, slug) {
    return !!user && !!slug
      && !RESERVED_PATHS.has(user)
      && slug !== 'sets'
      && !PROFILE_SUBPAGES.has(slug);
  }

  // ---------- Helpers de rede ----------

  function gmRequest(method, url, options = {}) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method,
        url,
        responseType: options.responseType,
        headers: options.headers,
        data: options.data,
        timeout: options.timeout,
        onload: (res) => {
          if (res.status >= 200 && res.status < 300) {
            resolve(res);
          } else {
            const err = new Error(`HTTP ${res.status} em ${url}`);
            err.status = res.status;
            reject(err);
          }
        },
        onerror: () => reject(new Error(`Erro de rede em ${url}`)),
        ontimeout: () => reject(new Error(`Timeout em ${url}`)),
        onabort: () => reject(new Error(`Pedido abortado em ${url}`)),
      });
    });
  }

  function gmGet(url) {
    return gmRequest('GET', url).then((res) => res.responseText);
  }

  function gmGetJSON(url) {
    return gmGet(url).then((text) => JSON.parse(text));
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  // ---------- Autenticação (sessão do utilizador) ----------
  // A API v2 exige o header "Authorization: OAuth <token>" nos pedidos de
  // escrita (criar/editar playlists) e para ver playlists PRIVADAS. O token
  // vive no cookie "oauth_token" do domínio soundcloud.com — lêmo-lo via
  // GM_cookie (consegue cookies httpOnly) ou document.cookie como fallback.

  function getOAuthTokenSync() {
    try {
      const m = document.cookie.match(/(?:^|;\s*)oauth_token=([^;]+)/);
      if (m) return decodeURIComponent(m[1]);
    } catch (e) { /* ignora */ }
    return null;
  }

  function getOAuthToken() {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      // Alguns managers alteraram a API de cookies e podem nunca chamar o
      // callback. Não deixar o pedido inteiro pendente por causa disso.
      const timer = setTimeout(() => finish(getOAuthTokenSync()), 2000);
      try {
        if (typeof GM_cookie !== 'undefined' && GM_cookie.list) {
          // O cookie pode estar registado com ou sem o ponto inicial no
          // dominio. Tenta as duas formas antes de usar document.cookie.
          const readDomain = (domain, next) => {
            try {
              GM_cookie.list({ domain }, (cookies, error) => {
                if (!error && cookies) {
                  const c = cookies.find((x) => x && x.name === 'oauth_token' && x.value);
                  if (c) return finish(c.value);
                }
                next();
              });
            } catch (e) {
              next();
            }
          };
          readDomain('.soundcloud.com', () => {
            readDomain('soundcloud.com', () => finish(getOAuthTokenSync()));
          });
          return;
        }
      } catch (e) { /* cai no sync */ }
      finish(getOAuthTokenSync());
    });
  }

  // Devolve headers com Authorization se houver token; senão {} (anónimo).
  async function authedHeaders(extra) {
    const token = await getOAuthToken();
    const h = Object.assign({}, extra || {});
    if (token) h['Authorization'] = `OAuth ${token}`;
    return h;
  }

  // Pedido com autenticação de sessão (para escrita e listas privadas).
  async function authedGmRequest(method, url, options = {}) {
    const headers = await authedHeaders(options.headers);
    return gmRequest(method, url, Object.assign({}, options, { headers }));
  }

  // Pedido de ESCRITA que, em erro, inclui o corpo da resposta na mensagem
  // (o erro genérico "HTTP 403 em ..." não diz o porquê).
  function gmRequestWrite(method, url, headers, data) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method,
        url,
        headers,
        data,
        onload: (res) => {
          if (res.status >= 200 && res.status < 300) return resolve(res);
          const body = (res.responseText || '').replace(/\s+/g, ' ').trim().slice(0, 300);
          const err = new Error(`HTTP ${res.status} em ${url}${body ? ' — ' + body : ''}`);
          err.status = res.status;
          reject(err);
        },
        onerror: () => reject(new Error(`Erro de rede em ${url}`)),
      });
    });
  }

  // Pedido à API v2 feito com o XMLHttpRequest NATIVO da página (o mesmo
  // mecanismo que o site usa via jQuery): envia o body EXATAMENTE como
  // dado (JSON válido), os cookies de sessão (withCredentials → oauth_token
  // e o cookie anti-bot _datadome) e os headers reais do browser. O
  // GM_xmlhttpRequest era bloqueado pelo anti-bot (DataDome) e o fetch da
  // página pode ser patched pelo site (que altera o body → "Unable to
  // parse JSON"). O XHR nativo do browser não é patched e o body chega
  // intacto.
  function scApiFetch(method, url, bodyObj) {
    return new Promise((resolve, reject) => {
      const XHRClass = getNativeXhr();
      const xhr = new XHRClass();
      xhr.open(method, url, true);
      // CRÍTICO: withCredentials=false. Com true + Access-Control-Allow-Origin: *
      // (como a API da SC responde), o browser BLOQUEIA o pedido cross-origin.
      // A autenticação é feita por header Authorization: OAuth, não por cookie.
      xhr.withCredentials = false;
      // headers exatamente como o jQuery do site os envia
      Object.keys(SITE_HEADERS).forEach((k) => xhr.setRequestHeader(k, SITE_HEADERS[k]));
      getOAuthToken().then((token) => {
        if (token) xhr.setRequestHeader('Authorization', `OAuth ${token}`);
        xhr.onload = () => {
          const text = xhr.responseText || '';
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve({ status: xhr.status, responseText: text });
          } else {
            const clean = text.replace(/\s+/g, ' ').trim().slice(0, 300);
            const err = new Error(`HTTP ${xhr.status} em ${url}${clean ? ' — ' + clean : ''}`);
            err.status = xhr.status;
            err.body = text;
            reject(err);
          }
        };
        xhr.onerror = () => reject(new Error(`Erro de rede (XHR) em ${url}`));
        xhr.send(bodyObj ? JSON.stringify(bodyObj) : undefined);
      }).catch((tokenErr) => {
        // se o erro veio do XHR (não do token), propaga-o com detalhe
        if (tokenErr && tokenErr.message && /token/i.test(tokenErr.message)) {
          reject(tokenErr);
        } else {
          reject(new Error('Não consegui ler o token de sessão. (' + (tokenErr && tokenErr.message || 'erro') + ')'));
        }
      });
    });
  }

  // Pedido executado DENTRO da página (script injetado): usa o fetch atual
  // da página — o mesmo ambiente com que o site funciona — e comunica o
  // resultado via postMessage. Último recurso se o XHR nativo falhar por
  // CORS.
  function scApiPageFetch(method, url, bodyObj) {
    return new Promise((resolve, reject) => {
      const id = 'scfb_' + Math.random().toString(36).slice(2) + '_' + Date.now();
      let settled = false;
      const finish = (fn, arg) => { if (!settled) { settled = true; clearTimeout(timer); window.removeEventListener('message', handler); fn(arg); } };
      const handler = (ev) => {
        const d = ev.data;
        if (d && d.__scfb && d.__scfb.id === id) {
          if (d.__scfb.err) finish(reject, new Error(d.__scfb.err));
          else if (d.__scfb.status >= 200 && d.__scfb.status < 300) finish(resolve, { status: d.__scfb.status, responseText: d.__scfb.text });
          else {
            const clean = (d.__scfb.text || '').replace(/\s+/g, ' ').trim().slice(0, 300);
            const err = new Error(`HTTP ${d.__scfb.status} em ${url}${clean ? ' — ' + clean : ''}`);
            err.status = d.__scfb.status;
            err.body = d.__scfb.text;
            finish(reject, err);
          }
        }
      };
      const timer = setTimeout(() => finish(reject, new Error('Timeout do pedido na página')), 25000);
      window.addEventListener('message', handler);
      // Usa o fetch DA PÁGINA (patched pelo site, igual ao que o site usa)
      // e inclui o Authorization. O body é passado COMO OBJETO quando
      // possível — o wrapper do site serializa-o à maneira dele (se
      // receber string, pode voltar a serializá-la e corrompê-la).
      getOAuthToken().then((token) => {
        // Serializa os headers como um objeto JSON completo. Assim o token
        // não é interpolado manualmente no código injetado (o que podia
        // partir a sintaxe se o token contivesse aspas ou barras invertidas).
        const headers = {
          'Content-Type': 'application/json; charset=UTF-8',
          'Accept': 'application/json, text/javascript, */*; q=0.01',
        };
        if (token) headers.Authorization = `OAuth ${token}`;

        const s = document.createElement('script');
        s.textContent = `(async()=>{try{
          const headers=${JSON.stringify(headers)};
          // O fetch da página é o wrapper usado pelo próprio site: recebe o
          // objeto e serializa-o. Não dupliques JSON.stringify aqui, senão
          // o corpo chega como uma string JSON dentro de outra string.
          const body=${bodyObj ? JSON.stringify(bodyObj) : 'null'};
          const r=await fetch(${JSON.stringify(url)},{method:${JSON.stringify(method)},headers,body,credentials:'omit'});
          const t=await r.text();
          window.postMessage({__scfb:{id:${JSON.stringify(id)},status:r.status,text:t}},'*');
        }catch(e){window.postMessage({__scfb:{id:${JSON.stringify(id)},err:String(e)}},'*');}})();`;
        (document.head || document.documentElement).appendChild(s);
        s.remove();
      }).catch((e) => finish(reject, e));
    });
  }

  // NOTA IMPORTANTE: o X-Requested-With NÃO pode ser enviado em pedidos
  // cross-origin (soundcloud.com → api-v2.soundcloud.com) — o browser faz
  // um preflight OPTIONS e a API não autoriza esse header, bloqueando o
  // pedido com erro de rede. O próprio jQuery do site só o adiciona em
  // pedidos same-domain (código: `crossDomain || ...`). Por isso usamos
  // apenas Content-Type simples nos pedidos à API.
  const SITE_HEADERS = {
    'Content-Type': 'application/json',
  };

  // true se o erro for o 400 "Unable to parse JSON" (problema de transporte/
  // body) — nestes casos vale a pena tentar outro mecanismo/formato.
  function isParseJsonError(e) {
    return !!e && (e.status === 400 || /Unable to parse JSON/.test(e.message || ''));
  }

  // Detecta a resposta de CAPTCHA do DataDome (403 com geo.captcha-delivery)


  // Lê o cookie anti-bot _datadome (é httpOnly → NÃO aparece em document.cookie;
  // só o GM_cookie o consegue ler). Devolve o valor ou null.


  // Variante alternativa do body: com urn em vez de id (a API aceita ambos
  // em muitos endpoints; se um formato der erro de parse, tenta o outro).
  function altBodyVariants(bodyObj) {
    if (!bodyObj || typeof bodyObj !== 'object') return [bodyObj];
    const variants = [bodyObj];
    const deep = (o) => JSON.parse(JSON.stringify(o));
    try {
      const p = bodyObj.playlist;
      if (p && Array.isArray(p.tracks)) {
        const v2 = deep(bodyObj);
        v2.playlist.tracks = p.tracks.map((t) => (t && t.id != null ? { urn: `soundcloud:tracks:${t.id}` } : t));
        variants.push(v2);
        const v3 = deep(bodyObj);
        v3.playlist.tracks = p.tracks.map((t) => (t && t.id != null ? { id: t.id, kind: 'track' } : t));
        variants.push(v3);
        // variante SEM wrapper (alguns endpoints aceitam {title, sharing, tracks})
        const v4 = deep(p);
        variants.push(v4);
      }
    } catch (e) { /* ignora */ }
    return variants;
  }

  // Transporte via jQuery (o mecanismo que o PRÓPRIO SITE usa para estes
  // pedidos — se o site funciona, jQuery funciona).
  async function scApiJquery(method, url, bodyObj) {
    // Espera pelo token ANTES de chamar jQuery.ajax(). Num beforeSend o
    // header era definido num .then() assíncrono, demasiado tarde para o
    // pedido, e as escritas ficavam sem Authorization.
    const token = await getOAuthToken();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timeout jQuery')), 25000);
      const headers = {};
      if (token) headers.Authorization = `OAuth ${token}`;
      jQuery.ajax({
        url,
        method,
        contentType: 'application/json',
        data: bodyObj ? JSON.stringify(bodyObj) : undefined,
        headers,
      }).done((data, ts, xhr) => {
        clearTimeout(timer);
        resolve({ status: xhr.status, responseText: typeof data === 'string' ? data : JSON.stringify(data) });
      }).fail((xhr) => {
        clearTimeout(timer);
        const text = (xhr && xhr.responseText) || '';
        const clean = text.replace(/\s+/g, ' ').trim().slice(0, 300);
        const err = new Error(`HTTP ${xhr && xhr.status} em ${url}${clean ? ' — ' + clean : ''}`);
        err.status = xhr && xhr.status;
        err.body = text;
        reject(err);
      });
    });
  }

  // Transporte via fetch nativo capturado (não patched pelo site).
  async function scApiNativeFetch(method, url, bodyObj) {
    const headers = Object.assign({}, SITE_HEADERS);
    const token = await getOAuthToken();
    if (token) headers['Authorization'] = `OAuth ${token}`;
    const resp = await getNativeFetch()(url, {
      method, headers,
      body: bodyObj ? JSON.stringify(bodyObj) : undefined,
      // sem credentials (auth por header; com credentials o CORS bloqueia com allow-*)
      credentials: 'omit',
    });
    const text = await resp.text().catch(() => '');
    if (!resp.ok) {
      const clean = text.replace(/\s+/g, ' ').trim().slice(0, 300);
      const err = new Error(`HTTP ${resp.status} em ${url}${clean ? ' — ' + clean : ''}`);
      err.status = resp.status;
      err.body = text;
      throw err;
    }
    return { status: resp.status, responseText: text };
  }

  // Escrita com vários transportes e formatos em sequência: tenta cada
  // combinação; só desiste quando TODAS falharem. Um 401/403 ou erro de rede
  // num transporte não prova que o pedido está errado — pode ser CORS,
  // anti-bot ou o wrapper da página — por isso tentamos os restantes.
  // Registra o histórico para diagnóstico.
  async function scApiWrite(method, url, bodyObj) {
    const transports = [];
    if (typeof jQuery !== 'undefined' && jQuery.ajax) transports.push(scApiJquery);
    transports.push(scApiFetch);       // XHR nativo
    transports.push(scApiNativeFetch); // fetch nativo capturado
    transports.push(scApiPageFetch);   // script injetado na página
    transports.push(gmFallbackWrite);  // último recurso: GM

    const variants = altBodyVariants(bodyObj);
    const attempts = [];
    let lastErr = null;
    for (const bodyV of variants) {
      for (const t of transports) {
        const nome = t.name || 'transporte';
        try {
          const res = await t(method, url, bodyV);
          return res;
        } catch (e) {
          lastErr = e;
          const bodySnippet = bodyV ? JSON.stringify(bodyV).slice(0, 100) : '(sem body)';
          const respBody = (e && e.body) ? (' | resposta: ' + String(e.body).slice(0, 250)) : '';
          attempts.push(`${nome} [body: ${bodySnippet}]: ${(e && e.message || '').slice(0, 90)}${respBody}`);
          // Continua para o próximo transporte: o erro pode ser do transporte,
          // não do corpo do pedido. DELETE é idempotente, seguro para tentar
          // novamente quando um transporte não chegou a concluir o pedido.
        }
      }
    }
    if (lastErr) {
      lastErr.attempts = attempts;
    }
    throw lastErr || new Error('Falha ao escrever na API');
  }

  // Fallback via GM (pode ser bloqueado pelo anti-bot, mas é a última carta).
  async function gmFallbackWrite(method, url, bodyObj) {
    const headers = await authedHeaders(Object.assign({}, SITE_HEADERS));
    const data = bodyObj ? JSON.stringify(bodyObj) : undefined;
    return gmRequestWrite(method, url, headers, data);
  }

  // ---------- client_id ----------

  // Valida um client_id fazendo um pedido de teste rápido ao /resolve
  // (lição da v2.49.0: client_id velho/envenenado = erros 400/403 estranhos).
  async function validateClientId(cid) {
    if (!cid || !/^[a-zA-Z0-9]{32}$/.test(cid)) return false;
    try {
      const testUrl = 'https://api-v2.soundcloud.com/resolve?url='
        + encodeURIComponent('https://soundcloud.com/f1lli/injusto-prod-t3ss')
        + '&client_id=' + cid;
      await gmRequest('GET', testUrl, { timeout: 8000 });
      return true;
    } catch (e) {
      // Só sabemos ao certo que o client_id está errado quando a API o
      // rejeita mesmo (401/403). Qualquer outra falha — bloqueador de
      // conteúdo, timeout, sem rede, a faixa de teste ter sido apagada
      // (404), etc. — não prova nada sobre o client_id em si, só que este
      // pedido de VALIDAÇÃO não chegou a bom porto. Nesses casos davamos
      // sempre este cid como inválido e íamos a cascata pelos fallbacks
      // seguintes, todos com o mesmo problema de rede pela frente — e no
      // fim "Não foi possível encontrar um client_id válido", mesmo tendo
      // um perfeitamente bom logo na primeira tentativa (o da própria
      // hidratação da página). Agora damos-lhe o benefício da dúvida: os
      // pedidos reais já têm o seu próprio retry em caso de 401.
      if (e && (e.status === 401 || e.status === 403)) return false;
      return true;
    }
  }

  async function discoverClientId() {
    // 1) o client_id que a PRÓPRIA página está a usar (apiClient no hydration)
    //    — o mais fiável, é o da sessão atual, e não faz NENHUM pedido de
    //    rede novo (só lê uma variável já presente na página).
    try {
      const hyd = window.__sc_hydration;
      if (hyd && hyd.forEach) {
        for (const entry of hyd) {
          if (entry && entry.hydratable === 'apiClient' && entry.data) {
            // A SoundCloud usava client_id; na hidratação atual o mesmo
            // valor aparece como apiClient.data.id (32 caracteres).
            const candidates = [entry.data.client_id, entry.data.id];
            for (const cid of candidates) {
              if (typeof cid === 'string' && cid && (await validateClientId(cid))) return cid;
            }
          }
        }
      }
    } catch (e) { /* ignora */ }

    // 2) procura diretamente no HTML já carregado da página atual — de
    //    novo, sem qualquer pedido de rede extra. Cobre o caso de
    //    bloqueadores de conteúdo (ex.: Brave Shields, uBlock) impedirem
    //    os pedidos das próximas etapas, que buscam ficheiros à parte.
    try {
      const cid = extractClientIdFromText(document.documentElement.outerHTML);
      if (cid && (await validateClientId(cid))) return cid;
    } catch (e) { /* ignora */ }

    // 3) bundles JS carregados NA PRÓPRIA PÁGINA (document.scripts) — ainda
    //    sem pedir nada de novo à rede, só lemos o atributo src de <script>
    //    que o browser já tem na página e pedimos O CONTEÚDO desse script
    //    (normalmente já em cache do próprio browser, por já ter sido
    //    carregado para a página funcionar).
    try {
      const inPageScripts = Array.from(document.scripts)
        .map((s) => s.src)
        .filter((src) => src && /a-v2\.sndcdn\.com\/assets\/.+\.js$/.test(src));
      for (const url of inPageScripts.reverse()) {
        try {
          const js = await gmGet(url);
          const cid = extractClientIdFromText(js);
          if (cid && (await validateClientId(cid))) return cid;
        } catch (e) {
          // tenta o próximo
        }
      }
    } catch (e) { /* ignora */ }

    // 4) fallback original: pede a home page e varre os bundles listados
    //    lá — é o caminho com MAIS pedidos de rede novos, por isso o mais
    //    exposto a bloqueadores de conteúdo; fica por último.
    let lastNetworkError = null;
    try {
      const html = await gmGet('https://soundcloud.com/');
      const scriptUrls = [...html.matchAll(/src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+?\.js)"/g)].map((m) => m[1]);
      for (const url of scriptUrls.reverse()) {
        try {
          const js = await gmGet(url);
          const cid = extractClientIdFromText(js);
          if (cid && (await validateClientId(cid))) return cid;
        } catch (e) {
          lastNetworkError = e;
        }
      }
    } catch (e) {
      lastNetworkError = e;
    }

    const hint = ' Se usas um bloqueador de conteúdo (Brave Shields, uBlock Origin, AdGuard, etc.), '
      + 'ele pode estar a bloquear os pedidos deste script à SoundCloud — tenta desativá-lo para '
      + 'soundcloud.com (no Brave: ícone do leão na barra de endereço → Shields down neste site) '
      + 'e recarrega a página.'
      + (lastNetworkError ? ` Último erro de rede: ${lastNetworkError.message || lastNetworkError}.` : '');
    throw new Error(`Não foi possível encontrar um client_id válido.${hint}`);
  }

  // Extrai um client_id (string de 32 caracteres alfanuméricos) de um bloco
  // de texto/JS, aceitando as poucas formas em que a SC o embebe.
  function extractClientIdFromText(text) {
    if (!text) return null;
    const patterns = [
      // Formato atual da hidratação: apiClient.data.id.
      /"hydratable"\s*:\s*"apiClient"[\s\S]{0,300}?"id"\s*:\s*"([a-zA-Z0-9]{32})"/,
      /client_id\s*[:=]\s*"([a-zA-Z0-9]{32})"/,
      /client_id=([a-zA-Z0-9]{32})/,
      /"clientId"\s*:\s*"([a-zA-Z0-9]{32})"/,
    ];
    for (const re of patterns) {
      const m = text.match(re);
      if (m) return m[1];
    }
    return null;
  }

  async function getClientId(forceRefresh = false) {
    if (!forceRefresh) {
      const cached = GM_getValue(CLIENT_ID_KEY, null);
      if (cached) {
        // valida o cache (assíncrono, mas sem bloquear: se for inválido,
        // os pedidos vão falhar e o retry do download trata de renovar)
        return cached;
      }
    }
    const id = await discoverClientId();
    GM_setValue(CLIENT_ID_KEY, id);
    return id;
  }

  // ---------- teu user ID + username ----------

  function findUserIdInHTML(html) {
    const patterns = [
      /"urn":"soundcloud:users:(\d+)"/,
      /"id":(\d+),"kind":"user"/,
      /soundcloud:users:(\d+)/,
    ];
    for (const re of patterns) {
      const match = html.match(re);
      if (match) return match[1];
    }
    return null;
  }

  async function getMyUserId(forceRefresh = false) {
    if (!forceRefresh) {
      const cachedId = GM_getValue(USER_ID_KEY, null);
      if (cachedId && cachedId !== LEGACY_FALLBACK_USER_ID) return cachedId;
      if (cachedId === LEGACY_FALLBACK_USER_ID) GM_setValue(USER_ID_KEY, null);
    }
    // 1) via /me com a sessão (fiável, funciona com o token do cookie)
    try {
      const token = await getOAuthToken();
      const clientId = await getClientId();
      const res = await gmRequest('GET', `https://api-v2.soundcloud.com/me?client_id=${clientId}`, {
        headers: token ? { 'Authorization': `OAuth ${token}` } : {},
      });
      const me = JSON.parse(res.responseText);
      if (me && me.id) {
        GM_setValue(USER_ID_KEY, String(me.id));
        return String(me.id);
      }
    } catch (e) {
      // sem sessão ou token inválido → tenta o HTML
    }
    try {
      const html = await gmGet('https://soundcloud.com/you');
      const foundId = findUserIdInHTML(html);
      if (foundId) {
        GM_setValue(USER_ID_KEY, foundId);
        return foundId;
      }
    } catch (e) {
      // cai no fallback
    }
    throw new Error('Não foi possível identificar o teu utilizador. Inicia sessão na SoundCloud e tenta novamente.');
  }

  // Busca (e cacheia) o TEU username através da API, usando o teu ID —
  // muito mais fiável do que tentar apanhá-lo por regex no HTML da página
  // /you, onde é fácil acabar por apanhar o permalink de outra coisa.
  async function getMyUsername(clientId, myId, forceRefresh = false) {
    if (!forceRefresh) {
      const cached = GM_getValue(MY_USERNAME_KEY, null);
      if (cached) return cached;
    }
    try {
      const user = await apiCall(`https://api-v2.soundcloud.com/users/${myId}`, clientId);
      if (user && user.permalink) {
        const uname = user.permalink.toLowerCase();
        GM_setValue(MY_USERNAME_KEY, uname);
        return uname;
      }
    } catch (e) {
      // ignora, cai no valor em cache antigo (se existir) ou null
    }
    return GM_getValue(MY_USERNAME_KEY, null);
  }

  function getCachedMyUsername() {
    return GM_getValue(MY_USERNAME_KEY, null);
  }

  // ---------- resolve (perfil de qualquer utilizador a partir do URL) ----------
  // Igual às outras chamadas de API: se o client_id em cache tiver expirado
  // (a SoundCloud roda-o de vez em quando), tenta descobrir um novo e repete
  // UMA vez antes de desistir. Antes disto, um client_id expirado fazia o
  // "amigos em comum" morrer logo com um 401 seco.
  async function resolveProfile(profileUrl, clientId, retried = false) {
    const url = `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(profileUrl)}&client_id=${clientId}`;
    try {
      return await gmGetJSON(url);
    } catch (e) {
      if (!retried && e.status === 401) {
        const freshId = await getClientId(true);
        return resolveProfile(profileUrl, freshId, true);
      }
      throw e;
    }
  }

  // ---------- chamadas genéricas paginadas ----------

  async function apiCall(path, clientId, retried = false) {
    const sep = path.includes('?') ? '&' : '?';
    const url = `${path}${sep}client_id=${clientId}`;
    try {
      return await gmGetJSON(url);
    } catch (e) {
      if (!retried && e.status === 401) {
        const freshId = await getClientId(true);
        return apiCall(path, freshId, true);
      }
      throw e;
    }
  }

  async function getAllPaginated(initialUrl, clientId, onProgress, maxPages = Infinity) {
    let items = [];
    let url = initialUrl;
    let page = 0;

    while (url && page < maxPages) {
      const data = await apiCall(url, clientId);
      items = items.concat(data.collection || []);
      page += 1;
      if (onProgress) onProgress(items.length, page);

      url = data.next_href || null;
      if (url) await sleep(250);
    }
    return { items, truncated: !!url };
  }

  // ---------- cache de "quem eu sigo" (reutilizado pelo follow-back e pelos mútuos) ----------

  async function getMyFollowingsCached(clientId, myId, forceRefresh, onProgress) {
    if (!forceRefresh) {
      const cached = GM_getValue(FOLLOWING_CACHE_KEY, null);
      if (cached && Date.now() - cached.timestamp < FOLLOWING_CACHE_MAX_AGE_MS) {
        return cached.users;
      }
    }
    const { items } = await getAllPaginated(
      `https://api-v2.soundcloud.com/users/${myId}/followings?limit=200`,
      clientId,
      onProgress
    );
    GM_setValue(FOLLOWING_CACHE_KEY, { timestamp: Date.now(), users: items });
    return items;
  }

  // ---------- unfollow ----------

  async function unfollowUser(myId, theirId, clientId) {
    // O endpoint usa a sessão (/me), não o ID do perfil visitado. Usar o
    // mesmo transporte robusto das outras escritas: o fetch direto sozinho
    // pode falhar por CORS/anti-bot e não tinha fallback para GM/XHR.
    const url = `https://api-v2.soundcloud.com/me/followings/${theirId}?client_id=${clientId}`;
    return scApiWrite('DELETE', url, null);
  }

  // ---------- histórico ----------
  //
  // Duas coisas vivem sob HISTORY_KEY:
  //  - snapshots: a "foto" de seguidores/following em cada verificação, só
  //    para conseguirmos calcular o diff da próxima vez (sc_fb_history).
  //  - events: um LOG cumulativo e persistente de "ganhei/perdi este
  //    seguidor" (sc_fb_history_events). Ao contrário do diff antigo (que
  //    só guardava a comparação mais recente e desaparecia na verificação
  //    seguinte), este log acumula ao longo do tempo — correr uma
  //    verificação nova só ACRESCENTA eventos, nunca apaga os anteriores.
  //    Só o botão "Limpar histórico" o esvazia.

  const HISTORY_EVENTS_KEY = 'sc_fb_history_events';
  const MAX_HISTORY_EVENTS = 500;

  function loadHistory() {
    return GM_getValue(HISTORY_KEY, []);
  }

  function loadHistoryEvents() {
    return GM_getValue(HISTORY_EVENTS_KEY, []);
  }

  function saveHistoryEvents(events) {
    while (events.length > MAX_HISTORY_EVENTS) events.shift();
    GM_setValue(HISTORY_EVENTS_KEY, events);
    return events;
  }

  function clearHistoryEvents() {
    GM_setValue(HISTORY_EVENTS_KEY, []);
  }

  function saveSnapshot(followers, following) {
    const history = loadHistory();
    history.push({
      timestamp: Date.now(),
      followerIds: followers.map((u) => u.id),
      followingIds: following.map((u) => u.id),
      // guardamos um mini-mapa id->{username,avatar_url} só para
      // conseguirmos mostrar nomes/miniaturas no histórico
      users: Object.fromEntries(
        [...followers, ...following].map((u) => [
          u.id,
          { username: u.username, avatar_url: u.avatar_url, permalink_url: u.permalink_url },
        ])
      ),
    });
    while (history.length > MAX_HISTORY_SNAPSHOTS) history.shift();
    GM_setValue(HISTORY_KEY, history);
    return history;
  }

  // Calcula o diff entre o snapshot anterior e o atual e ACRESCENTA os
  // eventos encontrados ao log persistente (não substitui nada).
  function diffSnapshotsAndAppendEvents(prev, curr) {
    if (!prev) return;
    const prevFollowers = new Set(prev.followerIds);
    const currFollowers = new Set(curr.followerIds);

    const ganhosIds = curr.followerIds.filter((id) => !prevFollowers.has(id));
    const perdidosIds = prev.followerIds.filter((id) => !currFollowers.has(id));

    if (!ganhosIds.length && !perdidosIds.length) return;

    const userOf = (id) => curr.users[id] || prev.users[id] || { username: `#${id}` };
    const now = Date.now();

    const novosEventos = [
      ...ganhosIds.map((id) => ({
        type: 'gain',
        id,
        username: userOf(id).username,
        avatar_url: userOf(id).avatar_url,
        permalink_url: userOf(id).permalink_url,
        when: now,
      })),
      ...perdidosIds.map((id) => ({
        type: 'loss',
        id,
        username: userOf(id).username,
        avatar_url: userOf(id).avatar_url,
        permalink_url: userOf(id).permalink_url,
        when: now,
      })),
    ];

    const events = loadHistoryEvents();
    events.push(...novosEventos);
    // mais recente primeiro
    events.sort((a, b) => b.when - a.when);
    saveHistoryEvents(events);
  }

  // ---------- Interface: estilos ----------

  function injectStyles() {
    const style = document.createElement('style');
    style.textContent = `
      #sc-fb-btn {
        position: fixed; bottom: 24px; right: 24px; z-index: 999999;
        width: 48px; height: 48px; display: flex; align-items: center; justify-content: center;
        background: linear-gradient(155deg, #ff6a1a, #ff5500 60%, #e64900);
        color: #fff; border: 1px solid rgba(255,255,255,0.18);
        border-radius: 50%; font-size: 20px; cursor: pointer;
        box-shadow: 0 4px 18px rgba(255,85,0,.35), 0 2px 8px rgba(0,0,0,.45);
        transition: transform .15s ease, box-shadow .15s ease;
        opacity: 1;
      }
      #sc-fb-btn:hover { transform: scale(1.08); box-shadow: 0 6px 22px rgba(255,85,0,.45), 0 3px 10px rgba(0,0,0,.5); }

      #sc-fb-panel {
        position: fixed; top: 5%; right: 24px; width: 380px; max-height: 88vh;
        background: #17171a; color: #eee; border-radius: 16px; z-index: 999999;
        font-family: sans-serif; box-shadow: 0 12px 40px rgba(0,0,0,.55), 0 0 0 1px rgba(255,255,255,.05);
        display: flex; flex-direction: column; overflow: hidden;
      }
      #sc-fb-panel header {
        background: linear-gradient(135deg, #ff7a2e, #ff5500 55%, #e64900);
        padding: 14px 16px; font-weight: 800; letter-spacing: .2px;
        display: flex; justify-content: space-between; align-items: center;
        box-shadow: 0 1px 0 rgba(255,255,255,.12) inset;
      }
      #sc-fb-panel header span { font-size: 14px; }
      #sc-fb-panel header button {
        background: rgba(0,0,0,0.18); border: none; color: #fff; font-size: 15px; cursor: pointer;
        width: 26px; height: 26px; border-radius: 50%; line-height: 1;
        display: inline-flex; align-items: center; justify-content: center;
        transition: background .15s ease, transform .12s ease;
      }
      #sc-fb-panel header button:hover { background: rgba(0,0,0,0.32); }
      #sc-fb-panel header button:active { transform: scale(0.9); }
      #sc-fb-tabs {
        display: flex; border-bottom: 1px solid rgba(255,255,255,0.08); flex-wrap: wrap;
        background: #1c1c20;
      }
      #sc-fb-tabs button {
        flex: 1; min-width: 70px; background: transparent; color: #8a8a92; border: none;
        padding: 11px 4px 9px; cursor: pointer; font-size: 11px; font-weight: 600;
        position: relative; transition: color .15s ease;
      }
      #sc-fb-tabs button:hover { color: #ccc; }
      #sc-fb-tabs button.active { color: #fff; }
      #sc-fb-tabs button.active::after {
        content: '';
        position: absolute; left: 14%; right: 14%; bottom: 0; height: 2px;
        background: var(--special-color, #ff5500);
        border-radius: 2px 2px 0 0;
        box-shadow: 0 0 8px rgba(255,85,0,.6);
      }
      #sc-fb-list { overflow-y: auto; padding: 6px 8px; flex: 1; }
      .sc-fb-user {
        display: flex; align-items: center; gap: 10px; padding: 8px 6px;
        border-radius: 10px; font-size: 13px;
        transition: background .12s ease;
      }
      .sc-fb-user:hover { background: rgba(255,255,255,0.04); }
      .sc-fb-user img {
        width: 32px; height: 32px; border-radius: 50%; object-fit: cover; background: #333;
        box-shadow: 0 0 0 1px rgba(255,255,255,0.08);
      }
      .sc-fb-user a { color: #f0f0f0; text-decoration: none; flex: 1; font-weight: 500; }
      .sc-fb-user a:hover { color: #fff; text-decoration: underline; }
      .sc-fb-unfollow-btn {
        background: rgba(255, 85, 0, 0.10); color: #ff8f4d;
        box-shadow: inset 0 0 0 1px rgba(255, 85, 0, 0.4);
        border: none; border-radius: 999px;
        font-size: 11px; font-weight: 700; padding: 5px 12px; cursor: pointer;
        transition: background .15s ease, box-shadow .15s ease, color .15s ease, transform .1s ease;
      }
      .sc-fb-unfollow-btn:hover {
        background: var(--special-color, #ff5500); color: #fff;
        box-shadow: inset 0 0 0 1px rgba(255, 85, 0, 0.8), 0 2px 10px rgba(255,85,0,.35);
      }
      .sc-fb-unfollow-btn:active { transform: scale(0.95); }
      .sc-fb-unfollow-btn:disabled { opacity: 0.45; cursor: default; box-shadow: none; background: rgba(255,255,255,.05); color: #888; }
      .sc-fb-banner-btn {
        background: rgba(59, 125, 216, 0.12); color: #9ecbff;
        box-shadow: inset 0 0 0 1px rgba(59, 125, 216, 0.45);
        border: none; border-radius: 8px;
        font-size: 14px; line-height: 1; padding: 5px 8px; cursor: pointer; flex-shrink: 0;
        transition: background .15s ease, box-shadow .15s ease, color .15s ease;
      }
      .sc-fb-banner-btn:hover { background: #3b7dd8; color: #fff; box-shadow: inset 0 0 0 1px rgba(59,125,216,.8); }
      .sc-fb-banner-btn:disabled { opacity: 0.5; cursor: default; }
      #sc-fb-status { padding: 18px 16px; font-size: 13px; color: #ccc; }
      #sc-fb-summary {
        padding: 11px 16px; font-size: 12px; color: #9a9aa2;
        border-bottom: 1px solid rgba(255,255,255,0.07); background: #1a1a1e;
      }
      #sc-fb-bulk-bar { padding: 10px 12px; border-bottom: 1px solid rgba(255,255,255,0.07); }
      #sc-fb-bulk-bar button {
        width: 100%; background: rgba(255, 85, 0, 0.10); color: #ff8f4d;
        box-shadow: inset 0 0 0 1px rgba(255, 85, 0, 0.4);
        border: none; border-radius: 10px; padding: 10px; font-size: 12px; font-weight: 700;
        cursor: pointer; transition: background .15s ease, box-shadow .15s ease, color .15s ease;
      }
      #sc-fb-bulk-bar button:hover {
        background: var(--special-color, #ff5500); color: #fff;
        box-shadow: inset 0 0 0 1px rgba(255,85,0,.8), 0 2px 12px rgba(255,85,0,.3);
      }
      #sc-fb-history-toolbar {
        display: flex; justify-content: flex-end; padding: 8px 8px; border-bottom: 1px solid rgba(255,255,255,0.07);
      }
      #sc-fb-history-clear {
        background: rgba(255,255,255,0.05); color: #ff8f4d;
        box-shadow: inset 0 0 0 1px rgba(255,255,255,0.12);
        border: none; border-radius: 999px; font-size: 11px; font-weight: 600;
        padding: 5px 12px; cursor: pointer;
        transition: background .15s ease, box-shadow .15s ease;
      }
      #sc-fb-history-clear:hover { background: rgba(255,85,0,.15); box-shadow: inset 0 0 0 1px rgba(255,85,0,.5); }
      .sc-fb-history-day {
        display: flex; align-items: center; gap: 10px; padding: 9px 6px;
        border-radius: 10px; font-size: 12px; transition: background .12s ease;
      }
      .sc-fb-history-day:hover { background: rgba(255,255,255,0.04); }
      .sc-fb-history-day img {
        width: 28px; height: 28px; border-radius: 50%; object-fit: cover; background: #333; flex-shrink: 0;
        box-shadow: 0 0 0 1px rgba(255,255,255,0.08);
      }
      .sc-fb-history-day .sc-fb-history-text { flex: 1; }
      .sc-fb-history-day .sc-fb-history-when { display: block; color: #797983; font-size: 10px; margin-top: 2px; }
      .sc-fb-history-day .sc-fb-gain { color: #6dd66d; font-weight: 700; }
      .sc-fb-history-day .sc-fb-loss { color: #ff6b6b; font-weight: 700; }

      #sc-mutual-badge {
        position: fixed; bottom: 82px; right: 24px; z-index: 999998;
        background: #1c1c20; color: #fff;
        box-shadow: inset 0 0 0 1px rgba(255,85,0,.45), 0 3px 14px rgba(0,0,0,.4);
        border-radius: 999px; padding: 7px 14px; font-size: 12px; font-weight: 700;
        font-family: sans-serif; cursor: pointer;
        max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        transition: box-shadow .15s ease, transform .15s ease;
      }
      #sc-mutual-badge:hover { box-shadow: inset 0 0 0 1px rgba(255,136,51,.7), 0 4px 16px rgba(0,0,0,.45); transform: scale(1.03); }
      #sc-mutual-list {
        position: fixed; bottom: 122px; right: 24px; width: 220px; max-height: 280px;
        background: #1c1c20; color: #eee;
        box-shadow: inset 0 0 0 1px rgba(255,85,0,.4), 0 8px 24px rgba(0,0,0,.45);
        border-radius: 14px; z-index: 999998; font-family: sans-serif;
        font-size: 12px;
        display: flex; flex-direction: column; overflow: hidden;
      }
      .sc-mutual-list-header {
        display: flex; align-items: center; justify-content: space-between;
        padding: 9px 11px; border-bottom: 1px solid rgba(255,255,255,0.08); font-weight: 700;
        flex-shrink: 0;
      }
      .sc-mutual-list-close {
        background: transparent; border: none; color: #999; font-size: 14px;
        cursor: pointer; padding: 0 2px; line-height: 1; transition: color .15s ease;
      }
      .sc-mutual-list-close:hover { color: var(--special-color, #ff5500); }
      .sc-mutual-list-items {
        overflow-y: auto; padding: 6px;
      }

      /* Linha extra abaixo das stats do perfil — não mete nada dentro da tabela */
      .sc-fb-profile-tools {
        display: flex; flex-wrap: wrap; gap: 8px; align-items: center;
        margin-top: 6px;
      }
      .sc-fb-profile-tools .sc-fb-native-link { margin-left: 0; }

      /* Links "nativos", embutidos junto às estatísticas de Following/
         Followers — agora como um pequeno chip com fundo translúcido e
         borda subtil, no mesmo estilo do resto do script, em vez de texto
         laranja solto com um emoji de lupa que destoava dos ícones a
         traço usados em todo o resto da interface. */
      .sc-fb-native-link {
        display: inline-flex; align-items: center; gap: 7px;
        margin-left: 8px;
        padding: 7px 14px 7px 11px;
        border-radius: 999px;
        background: rgba(255, 85, 0, 0.10);
        box-shadow: inset 0 0 0 1px rgba(255, 85, 0, 0.35);
        color: #ff8833 !important;
        font-weight: 700;
        font-size: 13px;
        letter-spacing: .1px;
        text-decoration: none !important;
        cursor: pointer; white-space: nowrap;
        vertical-align: middle;
        line-height: 1;
        transition: background .15s ease, box-shadow .15s ease, color .15s ease, transform .1s ease;
      }
      .sc-fb-native-link:hover {
        background: rgba(255, 85, 0, 0.18);
        box-shadow: inset 0 0 0 1px rgba(255, 85, 0, 0.55);
        color: #ffa366 !important;
      }
      .sc-fb-native-link:active { transform: scale(0.96); }
      .sc-fb-native-link-icon {
        display: inline-flex; align-items: center; justify-content: center;
        flex-shrink: 0;
      }
      .sc-fb-native-link-icon svg { width: 13px; height: 13px; display: block; }

      /* Wrapper dos botões extra por faixa (download/seleção). Vive como
         IRMÃO real do .sc-button-group, no fluxo normal do documento
         (display: inline-flex, sem position:fixed/absolute) — assim nunca
         precisa de recalcular coordenadas por scroll/resize/mutation, e
         nunca se sobrepõe visualmente aos botões nativos (like/repost/
         share/more), porque o próprio layout flex da barra de ações
         empurra o "More" para o lado como aconteceria com um botão nativo
         a mais. Por ser irmão (nunca filho) do grupo gerido pelo React,
         a reconciliação do React não o apaga nem o desalinha. */
      /* O footer da faixa (.sound__footer) põe .sound__soundActions e
         .sound__footerRight lado a lado, tipicamente em flex numa única
         linha sem wrap. Ao alargar .sound__soundActions com os nossos
         botões extra, sobrava menos espaço para .sound__footerRight — que,
         sem proteção, era comprimido ou empurrado para fora, escondendo o
         contador de comentários. As regras abaixo garantem que é sempre o
         nosso bloco de ações (dispensável, pode quebrar linha) que cede
         espaço primeiro, nunca os stats nativos (plays/comentários). */
      .sound__footer {
        flex-wrap: wrap;
      }
      .sound__footerRight,
      .sound__soundStats,
      .soundStats.sc-ministats-group {
        flex: 0 0 auto;
        min-width: max-content;
      }
      .sound__soundActions {
        flex: 1 1 auto;
        min-width: 0;
      }
      .soundActions.sc-button-toolbar {
        flex-wrap: wrap;
        row-gap: 4px;
        min-width: 0;
      }
      .sc-fb-track-extras {
        display: inline-flex; align-items: center; gap: 4px;
        vertical-align: middle;
        flex: 0 1 auto; /* pode encolher/quebrar linha primeiro — nunca empurra os stats */
      }
      /* Botões só-ícone (Download/Capa): largura compacta igual à dos
         botões nativos Share/More, para não alargar a linha de ações e
         empurrar .sound__footerRight (contadores de plays/comentários). */
      .sc-fb-download-btn.sc-button-icon,
      .sc-fb-cover-btn.sc-button-icon {
        flex: 0 0 auto;
      }
      /* Botão "Baixar todas" do cabeçalho de álbuns/playlists — mesmo
         visual neutro dos botões vizinhos (like/repost/share/copy/lista)
         em repouso, só ganhando destaque laranja no hover — igual ao
         comportamento nativo dos outros ícones da barra, sem contorno
         colorido permanente que o fazia destoar do resto do grupo.
         sc-button-medium (usado aqui por ter texto, ao contrário dos
         ícones vizinhos que são sc-button-icon) traz um fundo/borda
         próprios da SC com mais força que a nossa regra — por isso o
         reset tem de ser explícito com !important. */
      .sc-fb-dlall-btn {
        flex: 0 0 auto;
        background: transparent !important;
        border-color: rgba(255, 255, 255, 0.16) !important;
        color: #fff !important;
        box-shadow: none !important;
      }
      .sc-fb-dlall-btn:hover {
        background: rgba(255, 85, 0, 0.12) !important;
        border-color: var(--special-color, #f50) !important;
        color: var(--special-color, #f50) !important;
      }
      .sc-fb-dlall-btn[disabled] {
        opacity: 0.7;
      }

      /* ---------------------------------------------------------------
         PILL de controlos do mini-player (capa · faixa · velocidade)
         ---------------------------------------------------------------
         Em vez de 3 ícones soltos a flutuar na barra, o trio vive dentro
         de uma cápsula própria: fundo translúcido subtil, cantos bem
         arredondados, e um traço vertical fino a separar cada ícone —
         o mesmo tipo de agrupamento que apps de música usam para dizer
         "isto é um conjunto de ações relacionadas", sem imitar o
         quadrado/borda dos botões nativos da SC (que ficaria pesado ao
         lado de ícones planos como like/follow). O hover acende cada
         ícone com um leve glow laranja, coerente com --special-color. */
      #sc-fb-player-controls-overlay {
        display: inline-flex; align-items: stretch;
        gap: 0; /* os separadores fazem o trabalho do espaçamento visual */
        flex-shrink: 0;
        height: 30px;
        margin-left: 28px; /* respiro real em relação ao botão nativo anterior (lista) */
        margin-right: 4px;
        padding: 0 2px;
        border-radius: 15px;
        background: rgba(255, 255, 255, 0.06);
        box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.07);
        backdrop-filter: blur(2px);
        transition: background .18s ease, box-shadow .18s ease;
      }
      #sc-fb-player-controls-overlay:hover {
        background: rgba(255, 255, 255, 0.09);
        box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.11);
      }
      /* separador fino entre cada item da pill (não antes do primeiro) */
      #sc-fb-player-controls-overlay > *:not(:first-child) {
        position: relative;
      }
      #sc-fb-player-controls-overlay > *:not(:first-child)::before {
        content: '';
        position: absolute;
        left: 0; top: 50%;
        transform: translateY(-50%);
        width: 1px; height: 14px;
        background: rgba(255, 255, 255, 0.12);
      }
      #sc-fb-player-controls-overlay .sc-fb-pitch-btn,
      #sc-fb-player-controls-overlay #sc-fb-speed-btn {
        display: inline-flex; align-items: center; justify-content: center;
        margin: 0 !important;
        flex-shrink: 0;
        box-sizing: border-box;
      }
      #sc-fb-player-controls-overlay #sc-fb-speed-btn {
        padding: 0 12px 0 14px;
        white-space: nowrap;
      }
      .playbackSoundBadge__actions,
      .playbackSoundBadge__control,
      .playControls .soundActions {
        flex-shrink: 0;
      }

      /* Botões de download da capa/faixa atual — ícones planos dentro da
         pill, cada um com a sua "célula" de 34px para um alvo de toque
         confortável, com o separador fino a marcar a fronteira entre
         eles em vez de espaço vazio. */
      #sc-fb-player-controls-overlay .sc-fb-mini-dl-btn {
        position: relative;
        color: rgba(255, 255, 255, 0.75);
        cursor: pointer;
        flex-shrink: 0;
        box-sizing: border-box;
        margin: 0 !important;
        background: transparent !important;
        border: none !important;
        box-shadow: none !important;
        padding: 0 !important;
        width: 34px; height: 100%;
        border-radius: 15px;
        transition: color .15s ease, background .15s ease;
      }
      #sc-fb-player-controls-overlay .sc-fb-mini-dl-btn svg {
        display: block;
        width: 16px; height: 16px;
        margin: 0 auto;
      }
      #sc-fb-player-controls-overlay .sc-fb-mini-dl-btn:hover {
        color: var(--special-color, #f50);
        background: rgba(255, 85, 0, 0.12) !important;
      }
      #sc-fb-player-controls-overlay .sc-fb-mini-dl-btn:active {
        color: var(--special-color, #f50);
        transform: scale(0.92);
      }
      #sc-fb-player-controls-overlay .sc-fb-mini-dl-btn:focus-visible {
        outline: 2px solid var(--special-color, #f50);
        outline-offset: -2px;
      }
      /* loading: spinner a rodar em laranja (só cor, sem caixa) */
      #sc-fb-player-controls-overlay .sc-fb-mini-dl-btn.sc-fb-dl-loading {
        color: var(--special-color, #f50) !important;
      }
      #sc-fb-player-controls-overlay .sc-fb-mini-dl-btn.sc-fb-dl-loading svg {
        animation: sc-fb-spin .8s linear infinite;
      }
      /* sucesso: check verde com pequeno pop (só cor) */
      #sc-fb-player-controls-overlay .sc-fb-mini-dl-btn.sc-fb-dl-done {
        color: #7ac943 !important;
      }
      #sc-fb-player-controls-overlay .sc-fb-mini-dl-btn.sc-fb-dl-done svg {
        animation: sc-fb-pop .35s cubic-bezier(.2, .9, .3, 1.4);
      }
      @keyframes sc-fb-spin { to { transform: rotate(360deg); } }
      @keyframes sc-fb-pop {
        0% { transform: scale(.3); opacity: 0; }
        70% { transform: scale(1.18); opacity: 1; }
        100% { transform: scale(1); }
      }
      /* estados nos botões de download/capa da action bar de cada faixa —
         com keepIcon o ícone nunca é trocado por spinner/check: só gira
         no lugar durante o loading, igual ao resto da interface. */
      .sc-fb-download-btn.sc-fb-dl-loading,
      .sc-fb-cover-btn.sc-fb-dl-loading {
        color: var(--special-color, #ff5500) !important;
      }
      .sc-fb-download-btn.sc-fb-dl-loading svg,
      .sc-fb-cover-btn.sc-fb-dl-loading svg {
        animation: sc-fb-spin .8s linear infinite;
      }
      .sc-fb-download-btn.sc-fb-dl-done { color: #7ac943; }
      .sc-fb-download-btn.sc-fb-dl-done svg { animation: sc-fb-pop .35s cubic-bezier(.2, .9, .3, 1.4); }

      #sc-fb-speed-btn {
        display: inline-flex; align-items: center; justify-content: center;
        gap: 6px;
        height: 100% !important;
        min-height: 0 !important;
        line-height: 1;
        background: transparent !important;
        border: none !important;
        box-shadow: none !important;
        border-radius: 15px;
        transition: background .15s ease;
      }
      #sc-fb-speed-btn:hover {
        background: rgba(255, 85, 0, 0.12) !important;
      }
      #sc-fb-speed-btn .sc-fb-speed-icon {
        display: inline-flex; align-items: center; justify-content: center;
        color: var(--special-color, #f50);
        line-height: 1;
      }
      #sc-fb-speed-btn .sc-fb-speed-icon svg {
        width: 13px; height: 13px; display: block;
      }
      #sc-fb-speed-btn .sc-fb-speed-btn-label {
        font-size: 11px; font-weight: 800; white-space: nowrap;
        color: rgba(255, 255, 255, 0.85); line-height: 1;
        letter-spacing: .2px;
        font-variant-numeric: tabular-nums;
        display: inline-flex; align-items: center;
        transition: color .15s ease;
      }
      #sc-fb-speed-btn.active-rate .sc-fb-speed-btn-label { color: var(--special-color, #ff8833); }
      #sc-fb-speed-btn:hover .sc-fb-speed-btn-label { color: #fff; }

      #sc-fb-speed-popover {
        position: fixed; z-index: 999999;
        background:
          radial-gradient(120% 140% at 15% -10%, rgba(255,102,26,.05), transparent 55%),
          linear-gradient(165deg, #202023 0%, #17171a 45%, #121214 100%);
        border: 1px solid rgba(255,255,255,.09);
        border-radius: 18px;
        padding: 0;
        box-shadow:
          0 24px 60px rgba(0,0,0,.7),
          0 8px 20px rgba(0,0,0,.4),
          0 0 0 1px rgba(0,0,0,.4),
          inset 0 1px 0 rgba(255,255,255,.06),
          inset 0 0 40px rgba(255,102,26,.02);
        font-family: sans-serif;
        display: flex; flex-direction: column;
        min-width: 280px;
        overflow: hidden;
        animation: sc-fb-pop-in .18s cubic-bezier(.2,.9,.3,1.3);
      }
      @keyframes sc-fb-pop-in {
        from { opacity: 0; transform: translateY(6px) scale(.97); }
        to   { opacity: 1; transform: translateY(0) scale(1); }
      }

      .sc-fb-pop-header {
        display: flex; align-items: center; justify-content: space-between;
        padding: 11px 13px; position: relative;
        background: linear-gradient(180deg, rgba(255,255,255,.035), rgba(255,255,255,0));
        border-bottom: 1px solid rgba(255,255,255,.07);
      }
      .sc-fb-pop-header::after {
        /* linha de brilho quente por baixo do cabeçalho */
        content: ''; position: absolute; left: 13px; right: 13px; bottom: -1px; height: 1px;
        background: linear-gradient(90deg, transparent, rgba(255,120,40,.35), transparent);
      }
      .sc-fb-pop-title-group { display: flex; align-items: center; gap: 8px; }
      .sc-fb-pop-title-icon {
        width: 20px; height: 20px; color: #ff8a3d;
        display: flex; align-items: center; justify-content: center;
        background: radial-gradient(circle, rgba(255,102,26,.18), rgba(255,102,26,.03) 70%);
        border-radius: 7px;
        filter: drop-shadow(0 0 6px rgba(255,102,26,.35));
      }
      .sc-fb-pop-title-icon svg { width: 12px; height: 12px; }
      #sc-fb-reset-btn {
        background: rgba(255,255,255,.03); border: 1px solid rgba(255,255,255,.1); color: #9a9aa0;
        font-size: 11px; cursor: pointer; padding: 5px 10px; border-radius: 8px;
        transition: all .15s ease; display: flex; align-items: center; gap: 4px;
        font-weight: 700;
      }
      #sc-fb-reset-btn:hover { color: #ffab6b; border-color: rgba(255,102,26,.45); background: rgba(255,102,26,.09); }
      #sc-fb-reset-btn:active { transform: scale(.94); }

      .sc-fb-pop-body { padding: 13px; display: flex; flex-direction: column; gap: 13px; }
      .sc-fb-pop-section { display: flex; flex-direction: column; gap: 7px; }
      .sc-fb-pop-label {
        font-size: 9.5px; font-weight: 800; color: #6d6d76;
        text-transform: uppercase; letter-spacing: 1.1px;
        display: flex; align-items: center; gap: 6px;
      }
      .sc-fb-pop-label::after {
        content: ''; flex: 1; height: 1px;
        background: linear-gradient(90deg, rgba(255,255,255,.08), transparent);
      }

      /* ---------- Presets ---------- */
      .sc-fb-presets-row { display: grid; grid-template-columns: repeat(2, 1fr); gap: 7px; }
      .sc-fb-preset-btn {
        background: linear-gradient(180deg, #242427, #1c1c1f);
        color: #d6d6da; border: 1px solid rgba(255,255,255,.07); border-radius: 9px;
        padding: 9px 8px; font-size: 11.5px; font-weight: 700; cursor: pointer;
        font-family: inherit; white-space: nowrap; transition: all .16s ease;
        display: flex; align-items: center; justify-content: center;
        box-shadow: 0 1px 0 rgba(255,255,255,.03) inset, 0 2px 4px rgba(0,0,0,.2);
      }
      .sc-fb-preset-btn:hover {
        border-color: rgba(255,102,26,.4); color: #ffab6b;
        background: linear-gradient(180deg, #29262a, #201d20);
        transform: translateY(-1px);
        box-shadow: 0 4px 12px rgba(255,85,0,.12), 0 1px 0 rgba(255,255,255,.04) inset;
      }
      .sc-fb-preset-btn:active { transform: scale(.96) translateY(0); }
      .sc-fb-preset-btn.active {
        background: linear-gradient(160deg, rgba(255,110,30,.28), rgba(255,80,0,.1));
        border-color: #ff6a1a; color: #ffc296;
        box-shadow:
          0 0 0 1px rgba(255,102,26,.35),
          0 4px 16px rgba(255,85,0,.28),
          0 0 22px rgba(255,85,0,.1),
          inset 0 1px 0 rgba(255,180,120,.15);
      }

      /* ---------- Fader vertical estilo estúdio ---------- */
      .sc-fb-fader-wrap {
        display: flex; align-items: stretch; gap: 12px;
        background:
          linear-gradient(180deg, rgba(0,0,0,.3), rgba(0,0,0,.15)),
          repeating-linear-gradient(180deg, rgba(255,255,255,.012) 0px, rgba(255,255,255,.012) 1px, transparent 1px, transparent 3px);
        border-radius: 12px; padding: 11px 10px;
        border: 1px solid rgba(255,255,255,.06);
        box-shadow: inset 0 2px 8px rgba(0,0,0,.35), inset 0 -1px 0 rgba(255,255,255,.03);
      }
      .sc-fb-fader-track-col {
        position: relative; width: 40px; height: 124px; flex-shrink: 0;
        display: flex; justify-content: center;
      }
      .sc-fb-fader-scale {
        position: absolute; left: 0; top: 0; bottom: 0; width: 40px;
        display: flex; flex-direction: column; justify-content: space-between;
        padding: 2px 0; pointer-events: none;
      }
      .sc-fb-fader-scale span {
        font-size: 8px; font-weight: 700; color: #4c4c53;
        font-variant-numeric: tabular-nums; text-align: right; width: 20px;
        text-shadow: 0 1px 0 rgba(0,0,0,.4);
      }
      .sc-fb-fader-rail {
        position: absolute; left: 50%; top: 4px; bottom: 4px; width: 5px;
        transform: translateX(-50%);
        background: linear-gradient(180deg, #ff5500 0%, #3a3a3e 0%, #3a3a3e 100%);
        border-radius: 3px;
        box-shadow: inset 0 1px 2px rgba(0,0,0,.6), 0 0 0 1px rgba(0,0,0,.3);
      }
      .sc-fb-fader-rail::before {
        /* marca do centro (1.00x) */
        content: ''; position: absolute; left: -7px; right: -7px; top: 50%;
        height: 1px; background: rgba(255,255,255,.3); transform: translateY(-50%);
        box-shadow: 0 0 4px rgba(255,255,255,.15);
      }
      .sc-fb-fader-handle {
        position: absolute; left: 50%; width: 35px; height: 19px;
        transform: translate(-50%, -50%);
        /* metal escovado: múltiplas camadas para dar profundidade e reflexo */
        background:
          linear-gradient(180deg, rgba(255,255,255,.9) 0%, rgba(255,255,255,0) 8%, rgba(255,255,255,0) 92%, rgba(0,0,0,.15) 100%),
          repeating-linear-gradient(180deg, rgba(0,0,0,.04) 0px, rgba(0,0,0,.04) 1px, transparent 1px, transparent 2px),
          linear-gradient(180deg, #fafafa, #d4d4d8 55%, #b8b8bd);
        border-radius: 5px;
        box-shadow:
          0 3px 8px rgba(0,0,0,.55),
          0 1px 2px rgba(0,0,0,.3),
          inset 0 1px 0 rgba(255,255,255,.8),
          inset 0 -1px 1px rgba(0,0,0,.2);
        cursor: grab; touch-action: none;
        display: flex; align-items: center; justify-content: center;
        transition: box-shadow .14s ease;
      }
      .sc-fb-fader-handle::before {
        content: ''; width: 20px; height: 2px; background: #7d7d83; border-radius: 1px;
        box-shadow: 0 1px 0 rgba(255,255,255,.4);
      }
      .sc-fb-fader-handle:hover {
        box-shadow:
          0 4px 11px rgba(0,0,0,.6), 0 1px 2px rgba(0,0,0,.3),
          inset 0 1px 0 rgba(255,255,255,.9), inset 0 -1px 1px rgba(0,0,0,.2);
      }
      .sc-fb-fader-handle:active, .sc-fb-fader-handle.dragging {
        cursor: grabbing;
        box-shadow:
          0 0 0 4px rgba(255,102,26,.22), 0 4px 12px rgba(0,0,0,.6),
          inset 0 1px 0 rgba(255,255,255,.9);
      }

      .sc-fb-fader-info {
        flex: 1; display: flex; flex-direction: column; justify-content: space-between;
        min-width: 0;
      }
      .sc-fb-speed-readout-wrap { display: flex; flex-direction: column; gap: 2px; }
      .sc-fb-speed-readout {
        font-size: 25px; font-weight: 800; font-variant-numeric: tabular-nums;
        line-height: 1; cursor: text; letter-spacing: -.7px;
        border-radius: 7px; padding: 2px 5px; margin: -2px -5px;
        transition: background .12s ease;
        background: linear-gradient(180deg, #ffffff, #c9c9ce);
        -webkit-background-clip: text; background-clip: text; color: transparent;
        filter: drop-shadow(0 1px 1px rgba(0,0,0,.3));
        width: fit-content;
      }
      .sc-fb-speed-readout:hover { background: rgba(255,255,255,.06); -webkit-background-clip: initial; background-clip: initial; color: #fff; }
      .sc-fb-speed-readout.editing {
        background: rgba(255,85,0,.12); -webkit-background-clip: initial; background-clip: initial; color: #ffab6b;
        outline: 1px solid rgba(255,102,26,.5);
      }
      .sc-fb-step-cluster { display: flex; gap: 6px; margin-top: 10px; }
      .sc-fb-speed-step-btn {
        flex: 1;
        background: linear-gradient(180deg, #242427, #1c1c1f);
        color: #d6d6da; border: 1px solid rgba(255,255,255,.07); border-radius: 8px;
        height: 28px; font-size: 11.5px; font-weight: 700; cursor: pointer;
        font-family: inherit; transition: all .15s ease;
        box-shadow: 0 1px 0 rgba(255,255,255,.03) inset, 0 2px 4px rgba(0,0,0,.2);
      }
      .sc-fb-speed-step-btn:hover {
        border-color: rgba(255,102,26,.4); color: #ff9955; background: linear-gradient(180deg, #29262a, #201d20);
        transform: translateY(-1px);
      }
      .sc-fb-speed-step-btn:active { transform: scale(.92); }

      /* ---------- Pitch toggle ---------- */
      /* Agora um "chip" compacto — sem legenda visível (só title/tooltip),
         ícone do cadeado dentro de um selo circular com o próprio glow,
         em vez do botão-linha inteiro anterior com descrição por baixo. */
      .sc-fb-pitch-toggle {
        display: inline-flex; align-items: center; gap: 7px;
        background: linear-gradient(180deg, #242427, #1c1c1f);
        color: #ccc; border: 1px solid rgba(255,255,255,.07); border-radius: 999px;
        padding: 5px 14px 5px 5px; font-size: 11px; font-weight: 700; cursor: pointer;
        font-family: inherit; transition: all .18s cubic-bezier(.2,.8,.3,1.2); text-align: left;
        box-shadow: 0 1px 0 rgba(255,255,255,.03) inset, 0 2px 4px rgba(0,0,0,.2);
        width: fit-content;
      }
      .sc-fb-pitch-toggle .sc-fb-pitch-ic {
        font-size: 11px; width: 22px; height: 22px; flex-shrink: 0;
        display: flex; align-items: center; justify-content: center;
        border-radius: 50%;
        background: radial-gradient(circle, rgba(255,255,255,.07), rgba(255,255,255,.02) 70%);
        transition: transform .22s cubic-bezier(.3,1.6,.4,1), background .18s ease;
      }
      .sc-fb-pitch-toggle .sc-fb-pitch-word {
        letter-spacing: .1px; white-space: nowrap;
      }
      .sc-fb-pitch-toggle:hover { border-color: rgba(255,102,26,.35); transform: translateY(-1px); }
      .sc-fb-pitch-toggle:hover .sc-fb-pitch-ic { transform: rotate(-8deg); }
      .sc-fb-pitch-toggle:active { transform: scale(.97); }
      .sc-fb-pitch-toggle.locked {
        border-color: rgba(255,102,26,.45);
        background: linear-gradient(160deg, rgba(255,110,30,.14), rgba(255,80,0,.05));
        color: #ffab6b;
        box-shadow: 0 0 0 1px rgba(255,102,26,.2), 0 3px 10px rgba(255,85,0,.12);
      }
      .sc-fb-pitch-toggle.locked .sc-fb-pitch-ic {
        background: radial-gradient(circle, rgba(255,120,40,.28), rgba(255,120,40,.05) 70%);
        filter: drop-shadow(0 0 4px rgba(255,102,26,.4));
      }

      /* Download nas action bars das faixas — herda estilo .sc-button da SC */
      .sc-fb-download-btn.sc-button .sc-button-label { font-size: inherit; }

      /* Download de capa por faixa — herda estilo .sc-button da SC */
      .sc-fb-cover-btn.sc-button .sc-button-label { font-size: inherit; }
      .sc-fb-cover-btn svg { width: 16px; height: 16px; }
      .sc-fb-cover-btn { color: #b3b3b3; }
      .sc-fb-cover-btn:hover { color: #fff; }

      /* Botão discreto de download de capa — só aparece ao pairar sobre a
         própria capa (.sc-artwork), canto inferior-direito, para não competir
         visualmente com o artwork em listagens normais. Mesma linguagem
         visual dos botões da pill do mini-player: fundo translúcido,
         glow laranja subtil no hover, feedback tátil ao clicar — sem
         nunca trocar o ícone (sem check verde no fim do download). */
      .sc-fb-artwork-btn {
        position: absolute; left: 4px; bottom: 4px; z-index: 5;
        width: 24px; height: 24px; padding: 0;
        display: flex; align-items: center; justify-content: center;
        background: rgba(20, 20, 20, 0.72);
        box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.10);
        border: none; border-radius: 50%;
        cursor: pointer; opacity: 0;
        backdrop-filter: blur(1px);
        transition: opacity .12s ease, background .15s ease, box-shadow .15s ease, transform .1s ease;
      }
      .sc-fb-artwork-btn svg { width: 12px; height: 12px; }
      .sc-artwork:hover .sc-fb-artwork-btn,
      .sc-fb-artwork-btn:focus-visible {
        opacity: 1;
      }
      .sc-fb-artwork-btn:hover {
        background: rgba(255, 85, 0, 0.22);
        box-shadow: inset 0 0 0 1px rgba(255, 85, 0, 0.6), 0 0 12px rgba(255, 85, 0, 0.25);
        color: var(--special-color, #ff5500);
      }
      .sc-fb-artwork-btn:active { transform: scale(0.9); }
      .sc-fb-artwork-btn:disabled { opacity: 1; cursor: default; }
      /* loading: o próprio ícone gira no lugar (mesma animação sc-fb-spin
         usada no player), sem trocar de SVG nem mostrar check no fim */
      .sc-fb-artwork-btn.sc-fb-dl-loading {
        color: var(--special-color, #ff5500) !important;
      }
      .sc-fb-artwork-btn.sc-fb-dl-loading svg {
        animation: sc-fb-spin .8s linear infinite;
      }

      /* Botão de download do banner do cabeçalho de perfil — mesmo estilo
         discreto do botão de capa, mas ancorado ao elemento de fundo do
         cabeçalho (canto inferior-direito, para não sobrepor avatar/nome).
         Mesma cápsula translúcida + glow laranja do resto da interface. */
      .sc-fb-banner-header-btn {
        position: absolute; right: 10px; bottom: 10px; z-index: 5;
        width: 30px; height: 30px; padding: 0;
        display: flex; align-items: center; justify-content: center;
        background: rgba(20, 20, 20, 0.72);
        box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.10);
        border: none; border-radius: 50%;
        cursor: pointer; opacity: 0;
        backdrop-filter: blur(1px);
        transition: opacity .12s ease, background .15s ease, box-shadow .15s ease, transform .1s ease;
      }
      .sc-fb-banner-header-btn svg { width: 15px; height: 15px; }
      .sc-fb-banner-header-host:hover .sc-fb-banner-header-btn,
      .sc-fb-banner-header-btn:focus-visible {
        opacity: 1;
      }
      .sc-fb-banner-header-btn:hover {
        background: rgba(255, 85, 0, 0.22);
        box-shadow: inset 0 0 0 1px rgba(255, 85, 0, 0.6), 0 0 14px rgba(255, 85, 0, 0.3);
        color: var(--special-color, #ff5500);
      }
      .sc-fb-banner-header-btn:active { transform: scale(0.9); }
      .sc-fb-banner-header-btn:disabled { opacity: 1; cursor: default; }
      /* loading: mesmo giro do ícone, consistente com o resto da interface */
      .sc-fb-banner-header-btn.sc-fb-dl-loading {
        color: var(--special-color, #ff5500) !important;
      }
      .sc-fb-banner-header-btn.sc-fb-dl-loading svg {
        animation: sc-fb-spin .8s linear infinite;
      }
    `;
    document.head.appendChild(style);
  }

  // ---------- Localizar as estatísticas nativas (Following / Followers) ----------
  // A SoundCloud muda de vez em quando as classes exatas. Ordem de tentativa:
  //   1) Novo cabeçalho de perfil: a.infoStats__statLink[href$="/following|followers"]
  //   2) Markup antigo: .sc-ministats-followings / .sc-ministats-followers
  //   3) Link do perfil visitado que termine em /following ou /followers
  //   4) Elemento cujo texto seja literalmente "Following" / "Followers"

  function normalizeStatHref(href) {
    return (href || '').split('?')[0].replace(/\/$/, '').toLowerCase();
  }

  function hrefEndsWithStatPath(href, kind) {
    const suffix = kind === 'followings' ? 'following' : 'followers';
    return new RegExp(`/${suffix}s?$`).test(normalizeStatHref(href));
  }

  function findProfileInfoStats() {
    const pageUser = getProfileUsernameFromPath();
    if (!pageUser) return null;

    const infoStats = document.querySelector('.infoStats');
    if (!infoStats) return null;

    const followingLink = infoStats.querySelector('a.infoStats__statLink[href$="/following"]');
    if (followingLink) {
      const href = normalizeStatHref(followingLink.getAttribute('href'));
      const expected = `/${pageUser.toLowerCase()}/following`;
      if (href !== expected && !href.endsWith(expected)) return null;
    }
    return infoStats;
  }

  // ---------- Download do banner diretamente no cabeçalho do perfil ----------
  //
  // Além do botão 🖼 que já existia nas listas do painel (não te seguem /
  // não segues / mútuos), este bloco mete um botão equivalente ao de
  // download de capas (mesmo estilo, só visível ao pairar o rato) por cima
  // do próprio banner grande do cabeçalho — tanto no teu perfil como no de
  // qualquer outra pessoa que visites. Nunca aparece fora de uma página de
  // perfil "raiz" (getProfileUsernameFromPath já filtra feed/stream/listas).

  let profileHeaderBannerBtn = null;
  let profileHeaderBannerHost = null;
  let profileHeaderBannerUrlCache = null; // { username, visualUrl }

  // A SoundCloud desenha o fundo do cabeçalho como um elemento com
  // background-image inline dentro de .profileHeader — o nome exato da
  // classe já mudou algumas vezes, por isso tentamos vários seletores
  // conhecidos antes de cair numa busca genérica. A busca genérica EXCLUI
  // sempre qualquer coisa que pareça avatar (classe ou tamanho/proporção
  // quadrada) — o avatar também é pintado com background-image inline, e
  // sem este filtro o botão acabava a apanhar a foto de perfil em vez do
  // banner. O banner real é sempre bem mais LARGO do que ALTO (proporção
  // tipo faixa, nunca quadrado) e nunca vive dentro de .userAvatarBadge/
  // .sc-artwork/.image.
  function looksLikeAvatarEl(el) {
    if (el.closest('.userAvatarBadge, .sc-artwork, .image, .avatar, [class*="avatar" i], [class*="Avatar"]')) {
      return true;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    // avatar é sempre ~quadrado; banner é sempre bem mais largo que alto
    return rect.width / rect.height < 2;
  }

  function findProfileHeaderBackgroundEl() {
    const header = document.querySelector('.profileHeader, .profileHeaderBackground');
    if (!header) return null;

    const knownSelectors = [
      '.profileHeaderBackground__background',
      '.profileHeaderBackground__overlay',
      '.profileHeaderBackground',
      '.profileHeader__background',
    ];
    for (const sel of knownSelectors) {
      const el = header.querySelector(sel) || (header.matches(sel) ? header : null);
      if (el && el.style && el.style.backgroundImage && !looksLikeAvatarEl(el)) return el;
    }

    // reserva: descendente do cabeçalho com background-image inline que não
    // pareça avatar (nem por classe, nem por proporção quadrada)
    const candidates = header.querySelectorAll('*');
    for (const el of candidates) {
      if (el.style && el.style.backgroundImage && !looksLikeAvatarEl(el)) return el;
    }
    return null;
  }

  function removeProfileHeaderBannerButton() {
    if (profileHeaderBannerBtn) { profileHeaderBannerBtn.remove(); profileHeaderBannerBtn = null; }
    if (profileHeaderBannerHost) {
      profileHeaderBannerHost.classList.remove('sc-fb-banner-header-host');
      profileHeaderBannerHost = null;
    }
  }

  async function attachProfileHeaderBannerButton() {
    const username = getProfileUsernameFromPath();
    if (!username) {
      removeProfileHeaderBannerButton();
      profileHeaderBannerUrlCache = null;
      return;
    }

    const bgEl = findProfileHeaderBackgroundEl();
    if (!bgEl) {
      removeProfileHeaderBannerButton();
      return;
    }

    // host mudou (SPA re-renderizou o cabeçalho) — limpa o botão antigo
    if (profileHeaderBannerHost && profileHeaderBannerHost !== bgEl) {
      removeProfileHeaderBannerButton();
    }

    if (getComputedStyle(bgEl).position === 'static') {
      bgEl.style.position = 'relative';
    }
    bgEl.classList.add('sc-fb-banner-header-host');
    profileHeaderBannerHost = bgEl;

    if (profileHeaderBannerBtn && profileHeaderBannerBtn.isConnected) return;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sc-fb-banner-header-btn';
    btn.title = 'Transferir banner do perfil';
    btn.setAttribute('aria-label', 'Transferir banner do perfil');
    btn.innerHTML = `<div>${ARTWORK_ICON_SVG.trim()}</div>`;
    btn.addEventListener('click', async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();

      let visualUrl = profileHeaderBannerUrlCache && profileHeaderBannerUrlCache.username === username
        ? profileHeaderBannerUrlCache.visualUrl
        : null;

      if (!visualUrl) {
        const original = btn.innerHTML;
        btn.disabled = true;
        btn.classList.add('sc-fb-dl-loading');
        try {
          const clientId = await getClientId();
          const profile = await resolveProfile(`https://soundcloud.com/${username}`, clientId);
          if (profile && profile.visual_url) {
            visualUrl = profile.visual_url;
            profileHeaderBannerUrlCache = { username, visualUrl };
          }
        } catch (e) {
          console.error('[SC Header Banner Download]', e);
        } finally {
          btn.disabled = false;
          btn.classList.remove('sc-fb-dl-loading');
          btn.innerHTML = original;
        }
      }

      if (!visualUrl) {
        // último recurso: extrai diretamente do próprio elemento de fundo
        visualUrl = extractArtworkUrl(bgEl);
      }
      if (!visualUrl) {
        alert('Não consegui encontrar o banner deste perfil.');
        return;
      }

      downloadProfileBanner({ username, visual_url: visualUrl }, btn, true);
    });

    bgEl.appendChild(btn);
    profileHeaderBannerBtn = btn;
  }

  function getOrCreateProfileToolsContainer() {
    const infoStats = findProfileInfoStats();
    if (infoStats) {
      // Importante: nunca meter o nosso container DENTRO de .infoStats — esse
      // bloco costuma ser uma grelha/flex controlada pela própria SoundCloud
      // (linhas/colunas fixas), e um <div> extra lá dentro parte o layout.
      // Metemo-lo como IRMÃO logo a seguir, isolado do resto.
      let tools = infoStats.nextElementSibling;
      if (!tools || !tools.classList || !tools.classList.contains('sc-fb-profile-tools')) {
        tools = document.createElement('div');
        tools.className = 'sc-fb-profile-tools';
        infoStats.insertAdjacentElement('afterend', tools);
      }
      alignProfileToolsWithColumn(tools, infoStats);
      return tools;
    }

    const legacy = findMinistatContainer('followings');
    if (!legacy) return null;
    const host = legacy.closest('.userBadge__stats, .profileHeader, .g-flex-row') || legacy.parentElement;
    if (!host) return null;
    let tools = host.nextElementSibling;
    if (!tools || !tools.classList || !tools.classList.contains('sc-fb-profile-tools')) {
      tools = document.createElement('div');
      tools.className = 'sc-fb-profile-tools';
      host.insertAdjacentElement('afterend', tools);
    }
    alignProfileToolsWithColumn(tools, host);
    return tools;
  }

  // Alinha a margem esquerda do nosso bloco (.sc-fb-profile-tools) com a
  // mesma coluna de texto onde vivem "Seguidores/Exibir mais/78% de
  // uploads..." — em vez de assumir um valor fixo, lê o afastamento real
  // do próprio elemento de referência da SC (esquerda da caixa em relação
  // ao pai comum) e aplica-o como margin-left. Assim o chip fica sempre
  // alinhado, mesmo que a SC mude o layout/paddings no futuro.
  function alignProfileToolsWithColumn(tools, referenceEl) {
    if (!tools || !referenceEl) return;
    try {
      const parent = tools.parentElement;
      if (!parent) return;
      const parentLeft = parent.getBoundingClientRect().left;
      const refLeft = referenceEl.getBoundingClientRect().left;
      const offset = Math.round(refLeft - parentLeft);
      tools.style.marginLeft = offset > 0 ? `${offset}px` : '0';
    } catch (e) {
      // silencioso: pior caso, fica com o CSS padrão (margin-top apenas)
    }
  }

  function migrateLegacyProfileLinks() {
    document.querySelectorAll('.infoStats__stat .sc-fb-native-link, .infoStats__table .sc-fb-native-link')
      .forEach((el) => el.remove());
    document.querySelectorAll('.sc-fb-native-link:not([data-sc-fb])').forEach((el) => el.remove());
    document.querySelectorAll('.playControls .sc-fb-download-btn').forEach((el) => el.remove());
  }

  function dedupeNativeWidgets(kind) {
    const sel = kind ? `[data-sc-fb="${kind}"]` : '[data-sc-fb]';
    const els = [...document.querySelectorAll(sel)];
    els.slice(1).forEach((el) => el.remove());
  }

  function removeOrphanProfileTools() {
    document.querySelectorAll('.sc-fb-profile-tools').forEach((tools) => {
      if (!tools.querySelector('[data-sc-fb]')) tools.remove();
    });
  }

  function findProfileStatLink(kind) {
    const suffix = kind === 'followings' ? 'following' : 'followers';
    const pageUser = getProfileUsernameFromPath();

    const candidates = [...document.querySelectorAll('a.infoStats__statLink[href], a[href]')]
      .filter((a) => hrefEndsWithStatPath(a.getAttribute('href'), kind));

    if (!candidates.length) return null;

    if (pageUser) {
      const expected = `/${pageUser.toLowerCase()}/${suffix}`;
      const onProfile = candidates.find((a) => {
        const href = normalizeStatHref(a.getAttribute('href'));
        return href === expected || href.endsWith(expected);
      });
      if (onProfile) return onProfile;
    }

    const inInfoStats = candidates.find((a) => a.closest('.infoStats'));
    if (inInfoStats) return inInfoStats;

    return candidates[0];
  }

  function findMinistatContainer(kind) {
    const profileLink = findProfileStatLink(kind);
    if (profileLink) {
      return profileLink.closest('.infoStats__stat, .sc-ministats-item, li')
        || profileLink.parentElement;
    }

    const suffix = kind === 'followings' ? '/following' : '/followers';
    const infoStatLink = document.querySelector(`a.infoStats__statLink[href$="${suffix}"]`);
    if (infoStatLink) {
      return infoStatLink.closest('.infoStats__stat, .sc-ministats-item, li')
        || infoStatLink.parentElement;
    }

    const classSel = kind === 'followings' ? '.sc-ministats-followings' : '.sc-ministats-followers';
    const known = document.querySelector(classSel);
    if (known) return known;

    const label = kind === 'followings' ? 'following' : 'followers';
    const candidates = document.querySelectorAll('li, span, div, a');
    for (const el of candidates) {
      if (el.children.length > 0) continue;
      const text = (el.textContent || '').trim().toLowerCase();
      if (text === label) {
        return el.closest('.infoStats__stat, li') || el.parentElement;
      }
    }
    return null;
  }

  function injectNativeFollowBackLink() {
    dedupeNativeWidgets('followback');
    const tools = getOrCreateProfileToolsContainer();
    if (!tools) return false;
    if (tools.querySelector('[data-sc-fb="followback"]')) return true;

    const link = document.createElement('a');
    link.href = 'javascript:void(0)';
    link.className = 'sc-fb-native-link';
    link.dataset.scFb = 'followback';
    link.innerHTML = `<span class="sc-fb-native-link-icon">${SEARCH_ICON_SVG.trim()}</span><span>Follow Tracker</span>`;
    link.title = 'Ver quem não te segue de volta';
    link.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openPanel();
    });
    tools.appendChild(link);
    return true;
  }

  // ---------- Painel principal (follow-back / unfollow / histórico) ----------

  function createButton() {
    const btn = document.createElement('button');
    btn.id = 'sc-fb-btn';
    btn.textContent = '🔍';
    btn.title = 'Follow-back checker';
    btn.addEventListener('click', openPanel);
    document.body.appendChild(btn);
    return btn;
  }

  // Verifica se a página atual é o TEU perfil. Primeiro tenta comparar
  // localmente com o teu username em cache (rápido e não depende da API de
  // resolve, que se falhar silenciosamente fazia o botão desaparecer por
  // completo). Só cai para a API se ainda não tivermos o username em cache.
  async function isOwnProfilePage() {
    const username = getProfileUsernameFromPath();
    if (!username) return false;

    const cachedUsername = getCachedMyUsername();
    if (cachedUsername) {
      return cachedUsername.toLowerCase() === username.toLowerCase();
    }

    // primeira execução: obtém e cacheia o teu ID + username via /you + API
    try {
      const clientId = await getClientId();
      const myId = await getMyUserId();
      const freshUsername = await getMyUsername(clientId, myId, true);
      if (freshUsername) {
        return freshUsername.toLowerCase() === username.toLowerCase();
      }
    } catch (e) {
      // ignora, cai no resolve abaixo
    }

    // último recurso: resolve via API
    try {
      const clientId = await getClientId();
      const myId = await getMyUserId();
      const profile = await resolveProfile(`https://soundcloud.com/${username}`, clientId);
      return profile && profile.kind === 'user' && String(profile.id) === String(myId);
    } catch (e) {
      return false;
    }
  }

  let fbBtnEl = null;

  async function refreshFbButtonVisibility() {
    const shouldShow = await isOwnProfilePage();
    if (!shouldShow) {
      if (fbBtnEl) { fbBtnEl.remove(); fbBtnEl = null; }
      return;
    }

    // tenta primeiro o link "nativo" junto ao Following; se a estrutura da
    // página não bater certo (mudou o layout, etc.) usa o botão flutuante
    const nativeOk = injectNativeFollowBackLink();
    if (nativeOk) {
      if (fbBtnEl) { fbBtnEl.remove(); fbBtnEl = null; }
    } else if (!fbBtnEl) {
      fbBtnEl = createButton();
    }
  }

  // A SoundCloud é uma SPA em React: sempre que o bloco de estatísticas
  // (Following/Followers) é re-renderizado, o nosso link "nativo" é
  // apagado junto com o resto — e como isso não muda o URL, o
  // `watchUrlChanges` nunca dava por isso. Esta rotina de "auto-cura" corre
  // em intervalo curto e só verifica se os elementos continuam presentes,
  // reinserindo-os a partir de dados já em cache (não repete chamadas à API).
  function healNativeWidgets() {
    const cachedUsername = getCachedMyUsername();
    const pageUsername = getProfileUsernameFromPath();
    if (!pageUsername || (lastMutualResult && lastMutualResult.username !== pageUsername)) {
      // Garante que um widget de perfil não fica visível no feed durante a
      // navegação SPA, mesmo antes da próxima verificação assíncrona.
      removeMutualWidget();
      lastMutualResult = null;
    }
    const isOwn = cachedUsername && pageUsername
      && cachedUsername.toLowerCase() === pageUsername.toLowerCase();

    if (isOwn) {
      dedupeNativeWidgets('followback');
      let hasNative = document.querySelector('[data-sc-fb="followback"]');
      if (!hasNative) hasNative = injectNativeFollowBackLink();
      // Só removemos o botão flutuante DEPOIS de sabermos com certeza que o
      // link nativo existe (incluindo o que acabámos de injetar agora
      // mesmo) — antes, esta remoção usava um valor lido antes da injeção,
      // por isso o botão flutuante às vezes ficava para trás junto ao link
      // nativo, dando a sensação de "2 botões".
      if (hasNative && fbBtnEl) { fbBtnEl.remove(); fbBtnEl = null; }
    } else if (fbBtnEl && !document.body.contains(fbBtnEl)) {
      fbBtnEl = null;
    }

    if (lastMutualResult && lastMutualResult.username === pageUsername) {
      dedupeNativeWidgets('mutuals');
      const stillThere = mutualNativeEl && mutualNativeEl.isConnected;
      const stillThereBadge = mutualBadgeEl && mutualBadgeEl.isConnected;
      if (!stillThere && !stillThereBadge) renderMutualResult(lastMutualResult);
    }

    removeOrphanProfileTools();
    reconcileTrackExtras();
    attachArtworkDownloadButtons();
    attachProfileHeaderBannerButton();
  }

  let panelEl = null;
  let currentData = {
    naoSeguemDeVolta: [], naoSegues: [], mutuos: [],
    totalFollowing: 0, totalFollowers: 0,
  };
  let myIdCache = null;
  let clientIdCache = null;

  function openPanel() {
    if (panelEl) { panelEl.remove(); panelEl = null; }

    panelEl = document.createElement('div');
    panelEl.id = 'sc-fb-panel';
    panelEl.innerHTML = `
      <header><span>SoundCloud Follow Tracker</span><button id="sc-fb-close">✕</button></header>
      <div id="sc-fb-status">A preparar…</div>
    `;
    document.body.appendChild(panelEl);
    panelEl.querySelector('#sc-fb-close').addEventListener('click', () => {
      panelEl.remove(); panelEl = null;
    });

    runCheck();
  }

  function setStatus(text) {
    const el = panelEl && panelEl.querySelector('#sc-fb-status');
    if (el) el.textContent = text;
  }

  function renderResults() {
    if (!panelEl) return;
    panelEl.innerHTML = `
      <header><span>SoundCloud Follow Tracker</span><button id="sc-fb-close">✕</button></header>
      <div id="sc-fb-summary"></div>
      <div id="sc-fb-tabs">
        <button data-tab="naoSeguemDeVolta" class="active">Não te seguem (${currentData.naoSeguemDeVolta.length})</button>
        <button data-tab="naoSegues">Não segues (${currentData.naoSegues.length})</button>
        <button data-tab="mutuos">Mútuos (${currentData.mutuos.length})</button>
        <button data-tab="historico">Histórico</button>
      </div>
      <div id="sc-fb-bulk-bar" style="display:none;">
        <button id="sc-fb-bulk-unfollow">Deixar de seguir todos os que não seguem de volta (${currentData.naoSeguemDeVolta.length})</button>
      </div>
      <div id="sc-fb-list"></div>
    `;
    panelEl.querySelector('#sc-fb-close').addEventListener('click', () => {
      panelEl.remove(); panelEl = null;
    });
    panelEl.querySelector('#sc-fb-summary').textContent =
      `A seguir: ${currentData.totalFollowing} · Seguidores: ${currentData.totalFollowers}`;

    const tabs = panelEl.querySelectorAll('#sc-fb-tabs button');
    tabs.forEach((btn) => {
      btn.addEventListener('click', () => {
        tabs.forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        renderTab(btn.dataset.tab);
      });
    });

    panelEl.querySelector('#sc-fb-bulk-unfollow').addEventListener('click', bulkUnfollow);

    renderTab('naoSeguemDeVolta');
  }

  function renderTab(tab) {
    const bulkBar = panelEl.querySelector('#sc-fb-bulk-bar');
    bulkBar.style.display = tab === 'naoSeguemDeVolta' ? 'block' : 'none';

    if (tab === 'historico') {
      renderHistoryTab();
      return;
    }
    renderUserList(tab);
  }

  function renderUserList(tab) {
    const list = panelEl.querySelector('#sc-fb-list');
    const users = currentData[tab];
    if (!users.length) {
      list.innerHTML = `<div style="padding:12px;color:#888;">Nada por aqui 🎉</div>`;
      return;
    }
    list.innerHTML = users
      .map(
        (u) => `
        <div class="sc-fb-user" data-id="${u.id}">
          <img src="${(u.avatar_url || '').replace('-large', '-small')}" loading="lazy" />
          <a href="${u.permalink_url}" target="_blank" rel="noopener">${u.username}</a>
          ${u.visual_url ? `<button class="sc-fb-banner-btn" data-id="${u.id}" title="Transferir banner do perfil" aria-label="Transferir banner do perfil">🖼</button>` : ''}
          ${tab === 'naoSeguemDeVolta' ? `<button class="sc-fb-unfollow-btn" data-id="${u.id}">Unfollow</button>` : ''}
        </div>`
      )
      .join('');

    if (tab === 'naoSeguemDeVolta') {
      list.querySelectorAll('.sc-fb-unfollow-btn').forEach((btn) => {
        btn.addEventListener('click', () => handleSingleUnfollow(btn));
      });
    }

    list.querySelectorAll('.sc-fb-banner-btn').forEach((btn) => {
      const id = btn.dataset.id;
      const user = users.find((u) => String(u.id) === String(id));
      if (!user) return;
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        downloadProfileBanner(user, btn);
      });
    });
  }

  function renderHistoryTab() {
    const list = panelEl.querySelector('#sc-fb-list');
    const events = loadHistoryEvents();

    const toolbar = `
      <div id="sc-fb-history-toolbar">
        <button id="sc-fb-history-clear" ${events.length ? '' : 'disabled'}>Limpar histórico</button>
      </div>
    `;

    if (!events.length) {
      list.innerHTML = `${toolbar}<div style="padding:12px;color:#888;">Ainda sem eventos registados. Cada verificação nova compara com a anterior e vai acrescentando aqui quem começou/deixou de te seguir.</div>`;
      wireHistoryClearBtn(list);
      return;
    }

    const rows = events.map((ev) => {
      const avatar = (ev.avatar_url || '').replace('-large', '-small');
      const quando = new Date(ev.when).toLocaleString('pt-PT');
      const link = ev.permalink_url
        ? `<a href="${ev.permalink_url}" target="_blank" rel="noopener" style="color:inherit;text-decoration:none;">${ev.username}</a>`
        : ev.username;
      const texto = ev.type === 'gain'
        ? `<span class="sc-fb-gain">+ ${link}</span> começou a seguir-te`
        : `<span class="sc-fb-loss">− ${link}</span> deixou de te seguir`;
      return `
        <div class="sc-fb-history-day" data-id="${ev.id}">
          <img src="${avatar}" loading="lazy" />
          <span class="sc-fb-history-text">${texto}<span class="sc-fb-history-when">${quando}</span></span>
        </div>`;
    }).join('');

    list.innerHTML = toolbar + rows;
    wireHistoryClearBtn(list);
  }

  function wireHistoryClearBtn(list) {
    const clearBtn = list.querySelector('#sc-fb-history-clear');
    if (!clearBtn) return;
    clearBtn.addEventListener('click', () => {
      if (clearBtn.disabled) return;
      if (!confirm('Limpar todo o histórico de notificações (quem te deixou/começou a seguir)? Isto não afeta os teus seguidores reais, só o registo local.')) return;
      clearHistoryEvents();
      renderHistoryTab();
    });
  }

  // ---------- Unfollow (individual e em massa) ----------

  async function handleSingleUnfollow(btn) {
    const id = btn.dataset.id;
    const username = btn.closest('.sc-fb-user').querySelector('a').textContent;
    if (!confirm(`Deixar de seguir ${username}?`)) return;

    btn.disabled = true;
    btn.textContent = '…';
    try {
      await unfollowUser(myIdCache, id, clientIdCache);
      btn.closest('.sc-fb-user').remove();
      currentData.naoSeguemDeVolta = currentData.naoSeguemDeVolta.filter((u) => String(u.id) !== String(id));
      panelEl.querySelector(`[data-tab="naoSeguemDeVolta"]`).textContent = `Não te seguem (${currentData.naoSeguemDeVolta.length})`;
    } catch (e) {
      btn.disabled = false;
      btn.textContent = 'Unfollow';
      alert(`Não consegui deixar de seguir ${username}. Erro: ${e.message}\n\nIsto pode acontecer se a SoundCloud exigir mais do que a sessão do browser para ações de escrita.`);
    }
  }

  async function bulkUnfollow() {
    const alvo = [...currentData.naoSeguemDeVolta];
    if (!alvo.length) return;
    if (!confirm(`Vais deixar de seguir ${alvo.length} pessoas que não te seguem de volta. Isto não tem "desfazer" fácil — recomendo testares uma primeiro. Continuar?`)) return;

    let sucesso = 0;
    let falha = 0;
    for (const u of alvo) {
      setStatus(`A processar unfollows… ${sucesso + falha + 1}/${alvo.length}`);
      try {
        await unfollowUser(myIdCache, u.id, clientIdCache);
        sucesso++;
      } catch (e) {
        falha++;
      }
      await sleep(600); // devagar para não disparar rate-limit / deteção anti-bot
    }

    alert(`Feito. Sucesso: ${sucesso} · Falhas: ${falha}`);
    runCheck(); // recarrega tudo do zero para refletir o estado real
  }

  // ---------- Correr verificação completa ----------

  async function runCheck() {
    try {
      setStatus('A encontrar client_id…');
      clientIdCache = await getClientId();

      setStatus('A identificar o teu utilizador…');
      myIdCache = await getMyUserId();
      await getMyUsername(clientIdCache, myIdCache);

      setStatus('A carregar quem segues…');
      const following = await getMyFollowingsCached(clientIdCache, myIdCache, true, (n) =>
        setStatus(`A carregar quem segues… (${n})`)
      );

      setStatus('A carregar os teus seguidores…');
      const { items: followers } = await getAllPaginated(
        `https://api-v2.soundcloud.com/users/${myIdCache}/followers?limit=200`,
        clientIdCache,
        (n) => setStatus(`A carregar os teus seguidores… (${n})`)
      );

      const followerIds = new Set(followers.map((u) => u.id));
      const followingIds = new Set(following.map((u) => u.id));

      currentData = {
        totalFollowing: following.length,
        totalFollowers: followers.length,
        naoSeguemDeVolta: following.filter((u) => !followerIds.has(u.id)),
        naoSegues: followers.filter((u) => !followingIds.has(u.id)),
        mutuos: following.filter((u) => followerIds.has(u.id)),
      };

      const history = loadHistory();
      const prevSnapshot = history[history.length - 1] || null;
      const newSnapshotList = saveSnapshot(followers, following);
      diffSnapshotsAndAppendEvents(prevSnapshot, newSnapshotList[newSnapshotList.length - 1]);

      renderResults();
    } catch (err) {
      setStatus(`Erro: ${err.message}`);
      console.error('[SC Follow-back]', err);
    }
  }

  // ---------- Amigos em comum (em qualquer perfil visitado) ----------
  //
  // A própria SoundCloud usa, na sua UI, um endpoint dedicado para isto:
  //   /users/{idDoPerfilVisitado}/followers/followed_by/{teuId}
  // que devolve diretamente "dos seguidores desta pessoa, quais é que TU já
  // segues" — paginado do lado do servidor. Isto substitui a abordagem
  // antiga (percorrer manualmente até 15 páginas de TODOS os seguidores da
  // pessoa e cruzar localmente), que era lenta, gastava muitos pedidos e
  // partia-se facilmente em perfis com muitos seguidores. Confirmado a
  // funcionar (200 OK) inspecionando o tráfego real do próprio soundcloud.com.

  let mutualBadgeEl = null;
  let mutualNativeEl = null;
  let mutualListEl = null;
  let lastCheckedPath = null;
  let lastMutualResult = null; // { username, comuns, truncated } — para a auto-cura
  let mutualCheckGeneration = 0;

  function getProfileUsernameFromPath() {
    const path = location.pathname.replace(/^\/|\/$/g, '');
    if (!path) return null;
    const first = path.split('/')[0];
    if (RESERVED_PATHS.has(first)) return null;
    // páginas de faixa são /username/track-name — só queremos o perfil "raiz"
    if (path.includes('/')) return null;
    return first;
  }

  function removeMutualWidget() {
    if (mutualBadgeEl) { mutualBadgeEl.remove(); mutualBadgeEl = null; }
    if (mutualNativeEl) { mutualNativeEl.remove(); mutualNativeEl = null; }
    if (mutualListEl) { mutualListEl.remove(); mutualListEl = null; }
  }

  // Cria o elemento onde vamos mostrar o estado dos mútuos: tenta primeiro
  // encaixar como link nativo junto ao "Following" do perfil visitado; se
  // não encontrar essa estrutura, usa o badge flutuante como reserva.
  function createMutualDisplayEl() {
    dedupeNativeWidgets('mutuals');
    const tools = getOrCreateProfileToolsContainer();
    if (tools) {
      const link = document.createElement('a');
      link.href = 'javascript:void(0)';
      link.className = 'sc-fb-native-link';
      link.dataset.scFb = 'mutuals';
      link.textContent = 'A verificar amigos em comum…';
      tools.appendChild(link);
      mutualNativeEl = link;
      return link;
    }
    const badge = document.createElement('div');
    badge.id = 'sc-mutual-badge';
    badge.dataset.scFb = 'mutuals';
    badge.textContent = 'A verificar amigos em comum…';
    document.body.appendChild(badge);
    mutualBadgeEl = badge;
    return badge;
  }

  let mutualOutsideClickBound = false;
  let mutualRepositionRaf = null;

  function closeMutualList() {
    if (mutualRepositionRaf) { cancelAnimationFrame(mutualRepositionRaf); mutualRepositionRaf = null; }
    if (mutualListEl) { mutualListEl.remove(); mutualListEl = null; }
  }

  function repositionMutualList() {
    if (!mutualListEl || !mutualNativeEl || !mutualNativeEl.isConnected) return;
    const rect = mutualNativeEl.getBoundingClientRect();
    mutualListEl.style.top = `${rect.bottom + 6}px`;
    mutualListEl.style.left = `${Math.max(8, rect.left)}px`;
    mutualRepositionRaf = requestAnimationFrame(repositionMutualList);
  }

  function attachMutualListToggle(displayEl, comuns) {
    displayEl.addEventListener('click', () => {
      if (mutualListEl) { closeMutualList(); return; }
      mutualListEl = document.createElement('div');
      mutualListEl.id = 'sc-mutual-list';
      // quando é link nativo, a lista abre por baixo do próprio link em vez
      // de no canto flutuante fixo, e mantém-se ancorada a ele (via rAF)
      // enquanto está aberta — não só na abertura — para nunca ficar presa
      // numa coordenada antiga se a página se mover por baixo dela.
      if (mutualNativeEl) {
        mutualListEl.style.position = 'fixed';
        mutualListEl.style.bottom = 'auto';
        mutualListEl.style.right = 'auto';
      }
      mutualListEl.innerHTML = `
        <div class="sc-mutual-list-header">
          <span>${comuns.length} em comum</span>
          <button type="button" class="sc-mutual-list-close" title="Fechar">✕</button>
        </div>
        <div class="sc-mutual-list-items">
          ${comuns.map((u) => `<div class="sc-fb-user"><a href="${u.permalink_url}" target="_blank" rel="noopener">${u.username}</a></div>`).join('')}
        </div>
      `;
      document.body.appendChild(mutualListEl);
      if (mutualNativeEl) repositionMutualList();
      mutualListEl.querySelector('.sc-mutual-list-close').addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        closeMutualList();
      });
    });

    // fecha ao clicar fora — ligado uma única vez, nunca por cada toggle
    if (!mutualOutsideClickBound) {
      mutualOutsideClickBound = true;
      document.addEventListener('click', (e) => {
        if (!mutualListEl) return;
        if (mutualListEl.contains(e.target)) return;
        if (mutualNativeEl && mutualNativeEl.contains(e.target)) return;
        if (mutualBadgeEl && mutualBadgeEl.contains(e.target)) return;
        closeMutualList();
      });
    }
  }

  // Volta a desenhar o resultado já calculado (usado pela auto-cura, sem
  // repetir pedidos à API).
  function renderMutualResult(result) {
    const pageUsername = getProfileUsernameFromPath();
    if (!pageUsername || !result || result.username !== pageUsername) {
      // Não desenhar resultados de um perfil anterior no feed, numa faixa ou
      // noutro perfil durante a navegação SPA.
      removeMutualWidget();
      lastMutualResult = null;
      return;
    }
    removeMutualWidget();
    const displayEl = createMutualDisplayEl();
    const { comuns, truncated } = result;
    if (!comuns.length) {
      displayEl.textContent = truncated ? '🤝 Nenhum amigo em comum (parcial)' : '🤝 Nenhum amigo em comum';
      return;
    }
    displayEl.textContent = `🤝 ${comuns.length} em comum${truncated ? ' (parcial)' : ''}`;
    attachMutualListToggle(displayEl, comuns);
  }

  async function checkMutualsForCurrentPage() {
    const generation = ++mutualCheckGeneration;
    const pathAtStart = location.pathname;
    const username = getProfileUsernameFromPath();
    const isCurrentCheck = () => generation === mutualCheckGeneration
      && location.pathname === pathAtStart
      && getProfileUsernameFromPath() === username;

    removeMutualWidget();
    lastMutualResult = null;
    if (!username) return;

    const displayEl = createMutualDisplayEl();

    try {
      const clientId = await getClientId();
      if (!isCurrentCheck()) return;
      const myId = await getMyUserId();
      if (!isCurrentCheck()) return;
      const profile = await resolveProfile(`https://soundcloud.com/${username}`, clientId);
      if (!isCurrentCheck()) return;

      if (!profile || profile.kind !== 'user' || String(profile.id) === String(myId)) {
        removeMutualWidget();
        return;
      }

      // Endpoint nativo da própria SoundCloud: "dos seguidores de profile.id,
      // quais é que eu (myId) já sigo". Uma só chamada paginada em vez de
      // varrer manualmente todos os seguidores da pessoa.
      const { items: comuns, truncated } = await getAllPaginated(
        `https://api-v2.soundcloud.com/users/${profile.id}/followers/followed_by/${myId}?limit=200`,
        clientId,
        (n) => {
          if (isCurrentCheck()) displayEl.textContent = `A verificar amigos em comum… (${n})`;
        },
        MAX_MUTUAL_PAGES
      );
      if (!isCurrentCheck()) return;

      lastMutualResult = { username, comuns, truncated };
      renderMutualResult(lastMutualResult);
    } catch (e) {
      // Se o utilizador já mudou de página, esta chamada antiga não deve
      // voltar a desenhar o widget no feed ou noutro perfil.
      if (!isCurrentCheck()) return;
      const message = (e && e.message) || '';
      // Nem todo erro da API contém "client_id" no URL: um 404/401 do
      // endpoint não significa bloqueador. Só usamos uma mensagem específica
      // quando a descoberta do client_id é que falhou.
      const isClientIdError = /Não foi possível encontrar um client_id válido/i.test(message);
      displayEl.textContent = isClientIdError
        ? 'Erro: client_id indisponível (ver consola)'
        : 'Erro ao verificar amigos em comum';
      displayEl.title = message;
      console.error('[SC Mutuals]', e);
    }
  }

  // Roda em paralelo ao check de mútuos: não depende dele, só reutiliza o
  // mesmo "só corre em página de perfil raiz" via getProfileUsernameFromPath.

  function watchUrlChanges() {
    lastCheckedPath = location.pathname;
    setInterval(() => {
      if (location.pathname !== lastCheckedPath) {
        lastCheckedPath = location.pathname;
        checkMutualsForCurrentPage();
        refreshFbButtonVisibility();
        removeProfileHeaderBannerButton();
        attachProfileHeaderBannerButton();
      }
    }, 1500);

    // auto-cura: a SoundCloud pode re-renderizar o bloco de stats sem mudar
    // o URL (navegação client-side, troca de separador do perfil, etc.),
    // o que apaga os nossos links nativos. Verificamos com mais frequência
    // e sem tornar a chamar a API.
    setInterval(healNativeWidgets, 2000);
  }

  // ---------- Botão de download — nas action bars das faixas (like/repost/share) ----------

  const DOWNLOAD_ICON_SVG = `
    <svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M8 1.25a.75.75 0 0 1 .75.75v6.94l1.72-1.72a.75.75 0 1 1 1.06 1.06l-3 3a.75.75 0 0 1-1.06 0l-3-3a.75.75 0 1 1 1.06-1.06L7.25 8.94V2a.75.75 0 0 1 .75-.75z" fill="currentColor"/>
      <path d="M2.75 11.5a.75.75 0 0 1 .75.75v.5c0 .414.336.75.75.75h7.5a.75.75 0 0 0 .75-.75v-.5a.75.75 0 0 1 1.5 0v.5A2.25 2.25 0 0 1 11.75 15h-7.5A2.25 2.25 0 0 1 2 12.75v-.5a.75.75 0 0 1 .75-.75z" fill="currentColor"/>
    </svg>
  `;

  // ---------- Ícones minimalistas (traço) dos botões da barra do player ----------

  // Seta de download para uma "gaveta" — visual limpo, a traço.
  const MINI_DL_ICON_SVG = `
    <svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
      <path d="M8 2.25v7.25"/>
      <path d="M4.75 6.5 8 9.75l3.25-3.25"/>
      <path d="M2.75 13.25h10.5"/>
    </svg>
  `;

  // Capa/imagem (moldura + montanha + sol) com seta de download no canto.
  const MINI_COVER_ICON_SVG = `
    <svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
      <rect x="2.25" y="2.25" width="11.5" height="11.5" rx="2"/>
      <circle cx="6.1" cy="5.4" r="1.1"/>
      <path d="M4.6 11.1 7.2 7.9l2 2.3 1.4-1.7 1.7 2.2"/>
      <path d="M11.2 4.4v2.5"/>
      <path d="M9.9 5.7l1.3 1.3 1.3-1.3"/>
    </svg>
  `;

  // Lupa a traço — usada no chip "Follow-back" junto às stats do perfil,
  // no mesmo estilo minimalista dos outros ícones da barra do player.
  const SEARCH_ICON_SVG = `
    <svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="7" cy="7" r="4.25"/>
      <path d="M10.1 10.1 13.5 13.5"/>
    </svg>
  `;

  // Spinner (arco) — usado no estado de loading, gira via CSS.
  const SPINNER_ICON_SVG = `
    <svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
      <path d="M13.5 8a5.5 5.5 0 1 1-1.7-4"/>
    </svg>
  `;

  // Álbum/lista (3 faixas) — usado no botão "Baixar todas" da pill do player.
  const MINI_ALBUM_ICON_SVG = `
    <svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
      <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="2"/>
      <path d="M5.25 6.25h5.5"/>
      <path d="M5.25 8.5h5.5"/>
      <path d="M5.25 10.75h3.25"/>
    </svg>
  `;

  // Check — estado de sucesso.
  const CHECK_ICON_SVG = `
    <svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M3 8.5l3.2 3.2L13 4.8"/>
    </svg>
  `;

  // ---------- Estados visuais dos botões de download ----------
  // loading → spinner a rodar; sucesso → check (fica ~1.8s e volta ao
  // normal); erro → repõe o ícone original.
  // Quando keepIcon=true (usado na mini-player), o ícone NUNCA muda —
  // só a cor/classe de estado é aplicada, sem trocar o SVG por spinner/check.
  function setBtnLoading(btn, keepIcon) {
    btn.classList.remove('sc-fb-dl-done');
    btn.classList.add('sc-fb-dl-loading');
    if (!keepIcon) {
      btn.innerHTML = `<div>${SPINNER_ICON_SVG.trim()}</div>`;
    }
  }
  function setBtnSuccess(btn, restoreHtml, keepIcon) {
    btn.classList.remove('sc-fb-dl-loading');
    if (keepIcon) {
      // sem check verde: repõe já o ícone original e limpa os estados
      btn.disabled = false;
      if (restoreHtml) btn.innerHTML = restoreHtml;
      return;
    }
    btn.classList.add('sc-fb-dl-done');
    btn.innerHTML = `<div>${CHECK_ICON_SVG.trim()}</div>`;
    setTimeout(() => {
      btn.classList.remove('sc-fb-dl-done');
      btn.disabled = false;
      if (restoreHtml) btn.innerHTML = restoreHtml;
    }, 1800);
  }
  function setBtnError(btn, restoreHtml) {
    btn.classList.remove('sc-fb-dl-loading');
    btn.classList.remove('sc-fb-dl-done');
    btn.disabled = false;
    if (restoreHtml) btn.innerHTML = restoreHtml;
  }

  function sanitizeFilename(name) {
    return name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 150);
  }

  function findTrackUrlNearButton(likeBtn) {
    // sobe na árvore do DOM à procura de um link para uma faixa (/artista/faixa).
    // Nota: em álbuns/playlists os links vêm com contexto — ex:
    //   /kencarson/wheredoistart-1?in=kencarson/sets/xperiment-334691291
    // por isso a query/hash é ignorada antes de validar o padrão.
    let el = likeBtn;
    for (let i = 0; i < 8 && el; i++) {
      const links = el.querySelectorAll ? el.querySelectorAll('a[href]') : [];
      for (const a of links) {
        const raw = a.getAttribute('href') || '';
        const href = raw.split('#')[0].split('?')[0];
        // padrão de faixa: /username/track-name (2 segmentos, sem reservados);
        // aceita também URLs absolutas (https://soundcloud.com/...)
        const match = href.match(/^https?:\/\/soundcloud\.com\/([^\/]+)\/([^\/]+)$/)
          || href.match(/^\/([^\/]+)\/([^\/]+)$/);
        if (match && isTrackPath(match[1], match[2])) {
          return `https://soundcloud.com/${match[1]}/${match[2]}`;
        }
      }
      el = el.parentElement;
    }

    // Reserva: na página "hero" de uma faixa individual (ex:
    // soundcloud.com/artista/faixa), a action bar (.listenEngagement__actions)
    // normalmente não tem nenhum <a> para a própria faixa lá dentro — o link
    // está só no título, fora do alcance da subida acima. Se o botão estiver
    // dentro dessa action bar E o URL atual já for claramente uma página de
    // faixa (2 segmentos, sem reservados, sem /sets/), usamos o próprio
    // location.href em vez de desistir.
    if (likeBtn.closest('.listenEngagement__actions')) {
      const path = location.pathname.replace(/^\/|\/$/g, '');
      const parts = path.split('/');
      if (
        parts.length === 2
        && !RESERVED_PATHS.has(parts[0])
        && parts[1] !== 'sets'
      ) {
        return `https://soundcloud.com/${parts[0]}/${parts[1]}`;
      }
    }

    return null;
  }

  // DRM/FairPlay: playlists SAMPLE-AES com chave skd:// não podem ser
  // desencriptadas fora do leitor oficial (a SC usa isto nas faixas novas).
  function playlistIsDrm(playlist) {
    return /skd:\/\//.test(playlist) && /METHOD=(SAMPLE-AES|SAMPLE-AES-CTR)/.test(playlist);
  }

  // Procura, por ordem, um transcoding que DE FACTO responda com áudio:
  //   1. progressive  → mp3 direto (ficheiro único)
  //   2. hls audio/mpeg → mp3 em pedaços sem encriptação
  //   3. hls audio/mp4  → aac em pedaços sem encriptação
  // Os transcodings "cbc/ctr-encrypted-hls" são DRM (FairPlay) e nunca são
  // usados como fonte, mas se forem os ÚNICOS a responder, atira-se um erro
  // marcado como DRM para a mensagem ao utilizador ser honesta.
  async function fetchTrackAudioSource(track, clientId) {
    const transcodings = (track.media && track.media.transcodings) || [];
    const candidates = [
      transcodings.find((t) => t.format && t.format.protocol === 'progressive'),
      transcodings.find((t) => t.format && t.format.protocol === 'hls' && /mpeg/.test(t.format.mime_type || '')),
      ...transcodings.filter((t) => t.format && t.format.protocol === 'hls' && !/encrypted/.test(t.format.protocol)),
    ].filter(Boolean);

    const seen = new Set();
    let lastErr = null;
    for (const t of candidates) {
      if (seen.has(t)) continue;
      seen.add(t);
      try {
        const info = await gmRequest('GET', `${t.url}?client_id=${clientId}`)
          .then((res) => JSON.parse(res.responseText));
        if (!info || !info.url) continue;
        if (t.format.protocol === 'progressive') {
          return { type: 'progressive', url: info.url };
        }
        const playlist = await gmGet(info.url);
        if (!playlist || playlist.indexOf('#EXTM3U') === -1) continue;
        if (playlistIsDrm(playlist)) continue; // DRM → tenta o próximo
        return { type: 'hls', playlist, url: info.url, mimeType: t.format.mime_type || 'audio/mpeg' };
      } catch (e) {
        lastErr = e;
      }
    }

    // Lição da v2.49.0: ANTES de assumir DRM, tenta as variantes 'encrypted'
    // cuja playlist a CDN sirva SEM licença (sem EXT-X-KEY) — a SoundCloud é
    // inconsistente e algumas faixas "encriptadas" vêm em claro (é o truque
    // que sites como o klickaud aproveitam). Se a playlist tiver EXT-X-KEY
    // (AES/DRM real), desistimos e marcamos DRM.
    const encryptedVariants = transcodings
      .filter((t) => t.format && /encrypted/.test(t.format.protocol || ''))
      .sort((a, b) => {
        const mime = (t) => (t.format && t.format.mime_type) || '';
        const rank = (t) => (mime(t).includes('audio/mpeg') ? 0 : mime(t).includes('mpegurl') ? 1 : 2);
        return rank(a) - rank(b);
      });

    for (const t of encryptedVariants) {
      try {
        const info = await gmRequest('GET', `${t.url}?client_id=${clientId}`)
          .then((res) => JSON.parse(res.responseText));
        if (!info || !info.url) continue;
        const playlist = await gmGet(info.url);
        if (!playlist || playlist.indexOf('#EXTM3U') === -1) continue;
        if (playlistIsDrm(playlist)) continue; // EXT-X-KEY → DRM real, tenta o próximo
        // a CDN serve em claro apesar do nome "encrypted" → aproveita!
        return { type: 'hls', playlist, url: info.url, mimeType: t.format.mime_type || 'audio/mpeg' };
      } catch (e) {
        lastErr = e;
      }
    }

    // Se mesmo as variantes encrypted não servirem em claro, é DRM real.
    for (const t of encryptedVariants) {
      try {
        const info = await gmRequest('GET', `${t.url}?client_id=${clientId}`)
          .then((res) => JSON.parse(res.responseText));
        if (info && info.url) {
          const drmErr = new Error('DRM');
          drmErr.isDrm = true;
          throw drmErr;
        }
      } catch (e) {
        if (e.isDrm) throw e;
      }
    }

    throw lastErr || new Error('Esta faixa não tem nenhuma fonte de áudio acessível.');
  }

  // Descarrega uma playlist HLS não encriptada: segmentos mp3/aac descarregados
  // um a um e concatenados num único ficheiro (é assim que o próprio player da
  // SC monta o stream "hls"). Se a playlist usar AES-128 com chave http(s),
  // desencripta cada segmento com WebCrypto antes de concatenar.
  async function downloadHlsSource(src) {
    const base = src.url.replace(/[?#].*$/, '').split('/').slice(0, -1).join('/');
    const resolveUrl = (u) => /^https?:\/\//i.test(u) ? u : `${base}/${u.replace(/^\/+/, '')}`;

    const segments = [];
    let initUri = null;
    for (const rawLine of src.playlist.split(/\r?\n/)) {
      const line = rawLine.trim();
      const mapMatch = rawLine.match(/#EXT-X-MAP:URI="([^"]+)"/);
      if (mapMatch) { initUri = resolveUrl(mapMatch[1]); continue; }
      if (!line || line.startsWith('#')) continue;
      segments.push(resolveUrl(line));
    }
    if (!segments.length) throw new Error('playlist HLS sem segmentos.');

    // chave AES-128 (se existir e for http; skd:// é DRM e já foi filtrado)
    let key = null;
    const keyMatch = src.playlist.match(/#EXT-X-KEY:METHOD=AES-128,URI="([^"]+)"/);
    if (keyMatch && !/^skd:/i.test(keyMatch[1])) {
      const keyRes = await gmRequest('GET', resolveUrl(keyMatch[1]), { responseType: 'blob' });
      key = await keyRes.response.arrayBuffer();
    }

    const fetchPart = async (u, seq) => {
      const res = await gmRequest('GET', u, { responseType: 'blob' });
      let buf = await res.response.arrayBuffer();
      if (key) buf = await decryptAes128Segment(key, buf, seq);
      return new Uint8Array(buf);
    };

    const parts = [];
    if (initUri) parts.push(await fetchPart(initUri, -1));
    for (let i = 0; i < segments.length; i++) {
      parts.push(await fetchPart(segments[i], i));
      // rate-limit: pausa curta entre segmentos (lição da v2.49.0)
      await sleep(250);
    }

    const total = parts.reduce((sum, p) => sum + p.length, 0);
    const merged = new Uint8Array(total);
    let off = 0;
    for (const p of parts) { merged.set(p, off); off += p.length; }
    return new Blob([merged], { type: src.mimeType || 'audio/mpeg' });
  }

  async function decryptAes128Segment(keyBuf, dataBuf, seq) {
    const iv = new Uint8Array(16);
    let v = seq >= 0 ? seq : 0;
    for (let i = 15; i >= 0 && v > 0; i--) { iv[i] = v & 0xff; v = Math.floor(v / 256); }
    const key = await crypto.subtle.importKey('raw', keyBuf, { name: 'AES-CBC' }, false, ['decrypt']);
    return crypto.subtle.decrypt({ name: 'AES-CBC', iv }, dataBuf);
  }

  // Só funciona quando o próprio artista ativou "Download" nessa faixa
  // (track.downloadable === true). A API pública não dá acesso ao ficheiro
  // original fora disso — não há forma de contornar essa restrição, por
  // isso caímos sempre para o mp3 transcodificado quando não está disponível.
  async function tryGetOriginalDownloadUrl(track, clientId) {
    if (!track || !track.downloadable) return null;
    try {
      const url = `https://api-v2.soundcloud.com/tracks/${track.id}/download?client_id=${clientId}`;
      const info = await gmGetJSON(url);
      return (info && (info.redirectUri || info.redirect_uri || info.url)) || null;
    } catch (e) {
      return null;
    }
  }

  const CONTENT_TYPE_EXT_MAP = {
    'audio/mpeg': 'mp3', 'audio/mp3': 'mp3',
    'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav',
    'audio/flac': 'flac', 'audio/x-flac': 'flac',
    'audio/aiff': 'aiff', 'audio/x-aiff': 'aiff',
    'audio/ogg': 'ogg', 'audio/aac': 'aac',
    'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a',
  };

  function extFromResponseHeaders(headersText) {
    if (!headersText) return null;
    const match = headersText.match(/content-type:\s*([^\r\n;]+)/i);
    if (!match) return null;
    return CONTENT_TYPE_EXT_MAP[match[1].trim().toLowerCase()] || null;
  }

  // Resolve uma faixa com várias tentativas, porque o endpoint /resolve da SC
  // é exigente:
  //   - é case-sensitive no nome do utilizador (KEN-CARSON ≠ ken-carson → 404);
  //   - devolve 404 para faixas removidas/privadas/ocultas cujo link público
  //     deixou de existir, mesmo que ainda apareçam no DOM de um álbum.
  // Ordem: URL exato → variantes normalizadas (user/slug em minúsculas) →
  // fallback pelo conjunto atual (/user/sets/nome) → /tracks/{id} direto.
  async function resolveTrackWithFallbacks(trackUrl, clientId) {
    const variants = [trackUrl];
    try {
      const u = new URL(trackUrl);
      const segs = u.pathname.split('/').filter(Boolean);
      if (segs.length >= 2) {
        const base = `https://soundcloud.com/${segs[0]}/${segs[1]}`;
        variants.push(base);
        if (segs[0] !== segs[0].toLowerCase()) {
          variants.push(`https://soundcloud.com/${segs[0].toLowerCase()}/${segs[1]}`);
        }
        if (segs[1] !== segs[1].toLowerCase()) {
          variants.push(`https://soundcloud.com/${segs[0].toLowerCase()}/${segs[1].toLowerCase()}`);
        }
      }
    } catch (e) { /* URL malformado — segue só com o original */ }

    let lastErr = null;
    for (const v of [...new Set(variants)]) {
      try {
        const r = await resolveProfile(v, clientId);
        if (r && r.id) return r; // resolve funcionou (track OU playlist)
      } catch (e) {
        lastErr = e;
        if (e.status !== 404) throw e; // 401/429/outros: propaga (o resolveProfile já trata 401)
      }
    }

    // Fallback pelo álbum/playlist atual: em páginas /user/sets/nome, resolve
    // o CONJUNTO e casa a faixa pelo slug. Isto apanha faixas ocultas (Go+)
    // e slugs que mudaram — o objeto do set tem sempre o id da faixa.
    const fromSet = await resolveTrackFromCurrentSet(trackUrl, clientId);
    if (fromSet) return fromSet;

    throw lastErr || new Error(`HTTP 404 em ${trackUrl}`);
  }

  // Usa a página de álbum/playlist atual (/user/sets/nome) para obter a faixa
  // pelo slug. Se o objeto do set for só um placeholder (faixas ocultas têm
  // title/permalink null mas id presente), pede os detalhes via /tracks/{id}.
  async function resolveTrackFromCurrentSet(trackUrl, clientId) {
    const path = location.pathname.replace(/^\/|\/$/g, '');
    const parts = path.split('/');
    if (parts.length < 3 || parts[1] !== 'sets') return null;
    const slug = trackUrl.replace(/^https?:\/\/soundcloud\.com\//i, '').split('/').filter(Boolean).pop();
    if (!slug) return null;

    try {
      const setUrl = `https://soundcloud.com/${parts[0]}/${parts[1]}/${parts[2]}`;
      const set = await resolveProfile(setUrl, clientId);
      if (!set || (set.kind !== 'playlist' && set.kind !== 'system-playlist')) return null;

      const tracks = (set.tracks || []).filter((t) => t && t.id);
      let found = tracks.find((t) => {
        const pu = t.permalink_url || t.permalink || '';
        return pu.split('/').filter(Boolean).pop() === slug;
      }) || null;

      // Faixas ocultas vêm como placeholders (sem permalink/media). Pede os
      // detalhes de cada uma por id (limite de pedidos) e casa pelo slug real.
      if (!found) {
        const MAX_DETAILS = 40;
        for (const t of tracks.slice(0, MAX_DETAILS)) {
          try {
            const full = await apiCall(`https://api-v2.soundcloud.com/tracks/${t.id}`, clientId);
            t.__full = full; // reutiliza em baixo, se for a escolhida
            const pu = (full && (full.permalink_url || full.permalink)) || '';
            if (pu.split('/').filter(Boolean).pop() === slug) { found = full; break; }
          } catch (e) { /* continua para a seguinte */ }
        }
      }

      if (!found && tracks.length === 1) found = tracks[0];
      if (!found) return null;

      // placeholder sem media (faixa oculta) → detalhes diretos por id
      if (!found.media || !found.media.transcodings) {
        try {
          const full = found.__full || await apiCall(`https://api-v2.soundcloud.com/tracks/${found.id}`, clientId);
          if (full && full.id) return full;
        } catch (e) {
          return found; // devolve o que temos (a mensagem de erro será clara)
        }
      }
      return found;
    } catch (e) {
      return null;
    }
  }

  // Dispara o download de um blob no browser.
  function triggerDownload(blob, filename) {
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
  }

  // ---------- Gerador de ZIP mínimo, sem dependências externas ----------
  // Implementamos aqui o subconjunto mínimo do formato ZIP — entradas
  // "stored" (sem compressão), que qualquer descompactador (Windows,
  // macOS, 7-Zip, etc.) lê sem problema. Tudo em memória, síncrono, sem
  // workers nem bibliotecas externas — evita bibliotecas como o JSZip,
  // que em alguns ambientes de userscript com sandboxing ativo trava
  // silenciosamente (generateAsync nunca resolve nem rejeita).

  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      }
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function dosDateTime(date) {
    const d = date || new Date();
    const dosTime = ((d.getHours() & 0x1F) << 11) | ((d.getMinutes() & 0x3F) << 5) | ((d.getSeconds() >> 1) & 0x1F);
    const dosDate = (((d.getFullYear() - 1980) & 0x7F) << 9) | (((d.getMonth() + 1) & 0xF) << 5) | (d.getDate() & 0x1F);
    return { dosTime, dosDate };
  }

  function utf8Bytes(str) {
    return new TextEncoder().encode(str);
  }

  // Constrói um .zip (formato "stored", sem compressão) a partir de
  // [{ filename, buf: ArrayBuffer }]. Devolve um Blob pronto a descarregar.
  // onProgress(i, total) é chamado a cada ficheiro processado.
  function buildZip(entries, onProgress) {
    const { dosTime, dosDate } = dosDateTime();
    const localChunks = [];
    const centralChunks = [];
    let offset = 0;

    entries.forEach(({ filename, buf }, idx) => {
      const nameBytes = utf8Bytes(filename);
      const data = new Uint8Array(buf);
      const crc = crc32(data);
      const size = data.length;
      // Bit 11 (0x0800) = nome de ficheiro e comentário em UTF-8.
      // Sem esta flag, o formato ZIP assume CP437 por defeito e qualquer
      // acento/cedilha no nome (ex.: "ê", "ã", "ç") fica corrompido ao
      // extrair no Explorador/Finder/Arquivo — é a causa dos nomes errados.
      const UTF8_FLAG = 0x0800;

      // Local file header
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);   // signature
      local.setUint16(4, 20, true);            // version needed
      local.setUint16(6, UTF8_FLAG, true);     // flags: nome em UTF-8
      local.setUint16(8, 0, true);             // method: 0 = stored
      local.setUint16(10, dosTime, true);
      local.setUint16(12, dosDate, true);
      local.setUint32(14, crc, true);
      local.setUint32(18, size, true);         // compressed size
      local.setUint32(22, size, true);         // uncompressed size
      local.setUint16(26, nameBytes.length, true);
      local.setUint16(28, 0, true);            // extra field length
      localChunks.push(new Uint8Array(local.buffer), nameBytes, data);

      // Central directory header (guardado à parte, escrito no fim)
      const central = new DataView(new ArrayBuffer(46));
      central.setUint32(0, 0x02014b50, true);
      central.setUint16(4, 20, true);
      central.setUint16(6, 20, true);
      central.setUint16(8, UTF8_FLAG, true);   // flags: nome em UTF-8
      central.setUint16(10, 0, true);
      central.setUint16(12, dosTime, true);
      central.setUint16(14, dosDate, true);
      central.setUint32(16, crc, true);
      central.setUint32(20, size, true);
      central.setUint32(24, size, true);
      central.setUint16(28, nameBytes.length, true);
      central.setUint16(30, 0, true);
      central.setUint16(32, 0, true);
      central.setUint16(34, 0, true);
      central.setUint16(36, 0, true);
      central.setUint32(38, 0, true);
      central.setUint32(42, offset, true);     // offset do local header
      centralChunks.push(new Uint8Array(central.buffer), nameBytes);

      offset += local.buffer.byteLength + nameBytes.length + size;
      if (onProgress) onProgress(idx + 1, entries.length);
    });

    const centralStart = offset;
    let centralSize = 0;
    centralChunks.forEach((c) => { centralSize += c.length; });

    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(4, 0, true);
    end.setUint16(6, 0, true);
    end.setUint16(8, entries.length, true);
    end.setUint16(10, entries.length, true);
    end.setUint32(12, centralSize, true);
    end.setUint32(16, centralStart, true);
    end.setUint16(20, 0, true);

    const allParts = [...localChunks, ...centralChunks, new Uint8Array(end.buffer)];
    return new Blob(allParts, { type: 'application/zip' });
  }

  // Núcleo do download de UMA faixa (sem UI, reutilizável no download
  // individual e no "baixar todas"): resolve → obtém o blob (SC ou, se
  // protegida/DRM, alternativas: YouTube → fonte online → Audius → Internet
  // Archive) → dispara o download do ficheiro (ou devolve o blob sem
  // descarregar, quando collectOnly=true — usado para juntar tudo num zip).
  // Devolve { filename, source, title, blob? } ou atira erro (com
  // .altReasons preenchido se as alternativas falharem).
  async function downloadTrackFile(trackUrl, collectOnly) {
    // Lição da v2.49.0: se a 1ª tentativa falhar (não DRM, não 429), o
    // client_id em cache pode estar velho — renova e tenta UMA vez mais.
    let clientId = await getClientId();
    try {
      return await downloadTrackFileOnce(trackUrl, clientId, collectOnly);
    } catch (e) {
      if (e.isDrm || /^HTTP 429/.test(e.message || '')) throw e;
      const freshId = await discoverClientId().catch(() => null);
      if (freshId && freshId !== clientId) {
        clientId = freshId;
        GM_setValue(CLIENT_ID_KEY, freshId);
        return await downloadTrackFileOnce(trackUrl, clientId, collectOnly);
      }
      throw e;
    }
  }

  async function downloadTrackFileOnce(trackUrl, clientId, collectOnly) {
    let track = null;
    try {
      track = await resolveTrackWithFallbacks(trackUrl, clientId);

      if (!track || track.kind !== 'track') {
        const isList = track && (track.kind === 'playlist' || track.kind === 'system-playlist');
        throw new Error(isList
          ? 'isto é um álbum/playlist, não uma faixa individual.'
          : 'Não identifiquei uma faixa válida aqui.');
      }

      const filenameBase = sanitizeFilename(`${track.user ? track.user.username + ' - ' : ''}${track.title}`);
      let blob;
      let ext;

      const originalUrl = await tryGetOriginalDownloadUrl(track, clientId);
      if (originalUrl) {
        const res = await gmRequest('GET', originalUrl, { responseType: 'blob' });
        blob = res.response;
        ext = extFromResponseHeaders(res.responseHeaders) || 'wav';
      } else {
        const src = await fetchTrackAudioSource(track, clientId);
        if (src.type === 'progressive') {
          const audioRes = await gmRequest('GET', src.url, { responseType: 'blob' });
          blob = audioRes.response;
          ext = 'mp3';
        } else {
          // HLS (não encriptado): descarrega os segmentos e concatena num mp3/m4a
          blob = await downloadHlsSource(src);
          ext = /mp4|m4a/.test(src.mimeType) ? 'm4a' : 'mp3';
        }
      }

      const filename = `${filenameBase}.${ext}`;
      if (collectOnly) {
        return { filename, source: 'SoundCloud', title: track.title, blob };
      }
      triggerDownload(blob, filename);
      return { filename, source: 'SoundCloud', title: track.title };
    } catch (e) {
      // DRM ou stream inexistente na SC → tenta alternativas automaticamente
      if (e.isDrm || /404/.test(e.message || '')) {
        try {
          const fromAlt = await fetchFromAlternatives(track, trackUrl);
          if (fromAlt) {
            const ext = /webm/.test(fromAlt.mime) ? 'webm' : (/mp4|m4a/.test(fromAlt.mime) ? 'm4a' : 'mp3');
            const baseName = track && track.title
              ? sanitizeFilename(`${track.user ? track.user.username + ' - ' : ''}${track.title}`)
              : sanitizeFilename(fromAlt.title || 'faixa');
            const suffix = fromAlt.source ? ` (${fromAlt.source})` : '';
            const filename = `${baseName}${suffix}.${ext}`;
            if (collectOnly) {
              return { filename, source: fromAlt.source, title: fromAlt.title, blob: fromAlt.blob };
            }
            triggerDownload(fromAlt.blob, filename);
            return { filename, source: fromAlt.source, title: fromAlt.title };
          }
        } catch (altErr) {
          console.error('[SC Alt fallback]', altErr);
          e.altReasons = (altErr && altErr.altReasons) || null;
        }
      }
      throw e;
    }
  }

  async function downloadTrack(trackUrl, btn, keepIcon) {
    const originalHTML = btn.innerHTML;
    btn.disabled = true;
    setBtnLoading(btn, keepIcon);
    try {
      const result = await downloadTrackFile(trackUrl);
      if (result.source !== 'SoundCloud') {
        alert('Esta faixa estava protegida na SoundCloud — transferi a mesma '
          + `música de uma fonte alternativa: "${result.title}".`);
      }
      setBtnSuccess(btn, originalHTML, keepIcon);
    } catch (e) {
      let msg = e.message || String(e);
      if (e.isDrm) {
        msg = 'Esta faixa está protegida por DRM (streaming encriptado) e não encontrei '
          + 'a mesma música noutra plataforma (YouTube, Audius, Internet Archive).';
        if (e.altReasons && e.altReasons.length) {
          msg += '\n\nCausas:\n- ' + e.altReasons.join('\n- ');
        }
        msg += '\nSó dá para ouvir no site/app.';
      } else if (/^HTTP 429/.test(msg)) {
        msg = 'Demasiados pedidos em pouco tempo (rate-limit da SoundCloud). Espera 1-2 minutos e tenta outra vez.';
      } else if (/404/.test(msg)) {
        msg = 'Não encontrei o ficheiro de áudio (404). A faixa pode ter sido removida, '
          + 'ser privada, ou o stream público pode já não existir.';
      } else if (e.__ytConnectBlocked || /YouTube/.test(msg)) {
        msg = 'o Tampermonkey está a BLOQUEAR os pedidos ao YouTube (falta o @connect). '
          + 'Solução: apaga este script e instala-o de novo (v2.14.11) — o Tampermonkey '
          + 'vai pedir autorização para youtube.com/googlevideo.com, aceita. '
          + 'Sem isso, nenhum script consegue aceder ao YouTube a partir do SoundCloud.';
      }
      alert(`Não consegui transferir esta faixa. ${msg}`);
      console.error('[SC Download]', e);
      setBtnError(btn, originalHTML);
    }
  }

  // ---------- Baixar todas as faixas de um álbum/playlist ----------
  //
  // Botão no cabeçalho de páginas /user/sets/nome que descarrega TODAS as
  // faixas, uma a uma, usando o mesmo pipeline do botão individual
  // (SC → YouTube → fonte online → Audius → Internet Archive). Mostra o
  // progresso "N/total…" no próprio botão e um resumo no final.

  // Recolhe os URLs de todas as faixas do conjunto: primeiro pela API (é
  // autoritativa e inclui faixas que ainda não foram lazy-loaded na página),
  // depois complementa com as linhas do DOM (apanha faixas ocultas cujo
  // link público existe mas a API do conjunto não traz permalink).
  // Devolve { urls, setTitle, artistName } — os dois últimos usados para
  // nomear o .zip final (ex.: "Nome do Álbum - Artista.zip").
  async function collectAllTrackUrls() {
    const urls = [];
    const seen = new Set();
    let setTitle = null;
    let artistName = null;
    try {
      const clientId = await getClientId();
      // Importante: usar a URL "limpa" (sem querystring/hash) — a SC
      // costuma anexar parâmetros como "?in=outro-user/sets/outra-playlist"
      // quando se navega para aqui a partir de outro conjunto, e isso pode
      // fazer o /resolve falhar ou devolver o conjunto errado. O endpoint
      // só precisa do caminho da própria playlist/álbum.
      const cleanUrl = location.origin + location.pathname;
      const set = await resolveProfile(cleanUrl, clientId);
      if (set && (set.kind === 'playlist' || set.kind === 'system-playlist')) {
        setTitle = set.title || null;
        artistName = (set.user && (set.user.username || set.user.permalink)) || null;
        const userSlug = set.user && (set.user.permalink || set.user.username);
        for (const t of (set.tracks || [])) {
          if (!t || !t.id) continue;
          const pu = t.permalink_url
            || (t.permalink && userSlug ? `https://soundcloud.com/${userSlug}/${t.permalink}` : null);
          if (pu && !seen.has(pu)) { seen.add(pu); urls.push(pu); }
        }
      } else {
        console.warn('[SC dlAll] resolve não devolveu uma playlist/álbum. kind:', set && set.kind);
      }
    } catch (e) {
      console.warn('[SC dlAll] resolve do set falhou — a usar título da aba como nome do zip. Erro:', e && e.message);
    }
    document.querySelectorAll('.trackList__item, .trackList .trackItem, .soundList .sound').forEach((row) => {
      const like = row.querySelector('.sc-button-like');
      if (!like) return;
      const url = findTrackUrlNearButton(like);
      if (url && !seen.has(url)) { seen.add(url); urls.push(url); }
    });
    return { urls, setTitle, artistName };
  }

  // Núcleo partilhado: recebe uma lista de URLs de faixas já resolvida e o
  // nome a dar ao .zip final, e faz todo o resto (download + empacotamento
  // + um único ficheiro no fim). Usado tanto por "Baixar todas" (álbuns/
  // playlists) como por "Baixar likes" (faixas curtidas do utilizador).
  async function downloadTracksAsZip(btn, urls, zipBaseName) {
    if (!urls.length) {
      alert('Não encontrei faixas para baixar aqui.');
      return;
    }
    const originalHTML = btn.innerHTML;
    const label = btn.querySelector('.sc-button-label');
    btn.disabled = true;
    let ok = 0;
    const fails = [];
    const collected = []; // { filename, blob }
    const usedNames = new Set();
    try {
      for (let i = 0; i < urls.length; i++) {
        if (label) label.textContent = `Baixando ${i + 1}/${urls.length}…`;
        try {
          const result = await downloadTrackFile(urls[i], /* collectOnly */ true);
          // evita sobrescrever ficheiros com o mesmo nome dentro do zip
          let name = result.filename;
          if (usedNames.has(name)) {
            const dot = name.lastIndexOf('.');
            const base = dot > -1 ? name.slice(0, dot) : name;
            const ext = dot > -1 ? name.slice(dot) : '';
            let n = 2;
            while (usedNames.has(`${base} (${n})${ext}`)) n++;
            name = `${base} (${n})${ext}`;
          }
          usedNames.add(name);
          collected.push({ filename: name, blob: result.blob });
          ok++;
        } catch (e) {
          fails.push((e && e.message ? e.message.slice(0, 100) : 'erro desconhecido'));
        }
        // pequena folga entre downloads: dá tempo ao browser de processar o
        // ficheiro e evita martelar a API com pedidos em rajada
        await sleep(1200);
      }

      if (collected.length) {
        const totalBytes = collected.reduce((sum, c) => sum + (c.blob ? c.blob.size : 0), 0);
        const totalMB = totalBytes / (1024 * 1024);
        console.log(`[SC dlAll] a gerar zip: ${collected.length} ficheiro(s), ~${totalMB.toFixed(1)} MB`);
        if (label) label.textContent = `A preparar ficheiros…`;

        const buffers = [];
        for (let i = 0; i < collected.length; i++) {
          if (label) label.textContent = `A preparar ficheiros… ${i + 1}/${collected.length}`;
          const { filename, blob } = collected[i];
          try {
            const buf = await blob.arrayBuffer();
            buffers.push({ filename, buf });
          } catch (convErr) {
            console.error('[SC dlAll] falha ao ler blob para arrayBuffer:', filename, convErr);
            fails.push(`${filename}: falha ao preparar para o zip (${convErr && convErr.message})`);
          }
        }

        if (!buffers.length) {
          alert('Não consegui preparar nenhum ficheiro para o .zip.');
          return;
        }

        if (label) label.textContent = `A gerar .zip… (${totalMB.toFixed(0)} MB)`;
        let zipBlob;
        try {
          zipBlob = buildZip(buffers, (done, total) => {
            if (label) label.textContent = `A gerar .zip… ${done}/${total}`;
          });
        } catch (zipErr) {
          console.error('[SC dlAll] falha ao gerar zip:', zipErr);
          alert('Não consegui empacotar as faixas num .zip. '
            + `Erro: ${zipErr && zipErr.message ? zipErr.message : zipErr}`);
          return;
        }
        console.log(`[SC dlAll] zip pronto: ${(zipBlob.size / (1024 * 1024)).toFixed(1)} MB`);
        const zipName = sanitizeFilename(zipBaseName || 'faixas');
        triggerDownload(zipBlob, `${zipName}.zip`);
      }
    } finally {
      btn.disabled = false;
      btn.innerHTML = originalHTML;
    }
    let msg = collected.length
      ? `Baixadas ${ok} de ${urls.length} faixa(s) num único .zip.`
      : `Não consegui baixar nenhuma das ${urls.length} faixa(s).`;
    if (fails.length) {
      const shown = fails.slice(0, 8);
      msg += `\nFalharam ${fails.length}:\n- ` + shown.join('\n- ');
      if (fails.length > shown.length) msg += `\n- ... e mais ${fails.length - shown.length}`;
    }
    alert(msg);
  }

  async function downloadAllTracks(btn) {
    const { urls, setTitle, artistName } = await collectAllTrackUrls();
    // Nome do zip: "Álbum/Playlist - Artista" quando ambos são conhecidos
    // (vindos da API — é sempre o caminho preferido, dá o título limpo
    // sem qualquer texto de marketing). Só cai para o título da página
    // (document.title) se a API genuinamente falhar a resolver o conjunto.
    let zipName;
    if (setTitle && artistName) {
      zipName = `${setTitle} - ${artistName}`;
    } else if (setTitle) {
      zipName = setTitle;
    } else {
      zipName = extractSetTitleFromDocumentTitle(document.title) || 'playlist';
    }
    await downloadTracksAsZip(btn, urls, zipName);
  }

  // Extrai só o nome da playlist/álbum do <title> da aba, removendo o
  // texto de marketing que a SC injeta à volta — em QUALQUER idioma, não
  // só inglês. O padrão da SC é sempre "<algo> | <resto>" ou
  // "<algo> _ <resto>" (várias línguas usam "_" em vez de "|" nalgumas
  // localizações) — o nome real do conjunto é sempre o primeiro trecho,
  // antes do primeiro separador, por isso cortamos aí em vez de tentar
  // reconhecer a frase de marketing completa (frágil, muda por idioma).
  function extractSetTitleFromDocumentTitle(title) {
    if (!title) return null;
    const firstChunk = title.split(/\s*[|_]\s*/)[0].trim();
    return firstChunk || null;
  }

  // Cria/atualiza o botão "Baixar todas" no cabeçalho de álbuns/playlists
  // (grupo .listenEngagement__actions em páginas /user/sets/nome).
  function attachDownloadAllButton(group) {
    const path = location.pathname.replace(/^\/|\/$/g, '');
    const parts = path.split('/');
    if (parts.length < 3 || parts[1] !== 'sets') return;

    const extras = getOrCreateExtrasForGroup(group);
    if (extras.querySelector('.sc-fb-dlall-btn')) return;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sc-fb-dlall-btn sc-button sc-button-secondary sc-button-medium sc-button-responsive';
    btn.title = 'Baixar todas as faixas deste álbum/playlist';
    btn.setAttribute('aria-label', 'Baixar todas as faixas');
    btn.innerHTML = `<div>${DOWNLOAD_ICON_SVG.trim()}</div><span class="sc-button-label">Baixar todas</span>`;
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      downloadAllTracks(btn);
    });
    extras.appendChild(btn);
  }

  function scButtonSizeFrom(refBtn) {
    if (!refBtn) return 'sc-button-medium';
    return refBtn.classList.contains('sc-button-small') ? 'sc-button-small' : 'sc-button-medium';
  }

  function createDownloadButton(refBtn) {
    const size = scButtonSizeFrom(refBtn);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `sc-fb-download-btn sc-button sc-button-secondary ${size} sc-button-icon sc-button-responsive`;
    btn.title = 'Transferir (via script)';
    btn.setAttribute('aria-label', 'Download');
    btn.innerHTML = `<div>${DOWNLOAD_ICON_SVG.trim()}</div><span class="sc-button-label sc-visuallyhidden">Download</span>`;
    return btn;
  }

  // ---------- Download automático do YouTube (fallback para DRM) ----------
  //
  // Quando a faixa está protegida na SC (streams só com DRM), o botão de
  // download tenta encontrar a mesma música no YouTube — normalmente no
  // canal "Topic" auto-gerado pela distribuição (é o que sites como o
  // outros serviços fazem por baixo) — e baixa o áudio, tudo no mesmo botão.
  // Usa a API interna do YouTube (Innertube), sem serviços externos.

  const YT_WEB_KEY = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';
  const YT_ANDROID_KEY = 'AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w';
  const YT_ANDROID_VER = '20.12.43';
  const YT_ANDROID_UA = `com.google.android.youtube/${YT_ANDROID_VER} (Linux; U; Android 11) gzip`;
  const YT_COOKIE_FALLBACK = 'CONSENT=YES+cb.20210328-17-p0.en+FX+000; SOCS=CAI';

  // Falha de permissão do GM (@connect desativado no Tampermonkey).
  // Marca o erro para o utilizador receber uma mensagem clara.
  function markConnectBlocked(err) {
    const e = (err && err.message) || '';
    if (/not allowed|permission|blocked|GM_xmlhttpRequest|connect/i.test(e) || (err && err.status === 0)) {
      err.__ytConnectBlocked = true;
    }
    return err;
  }

  // Pedido à API interna do YouTube (Innertube).
  // Tenta primeiro GM_xmlhttpRequest (respeita @connect); se falhar por
  // bloqueio de permissão ou CORS, tenta fetch direto (alguns endpoints
  // respondem com CORS) — e marca o erro para diagnóstico.
  async function ytInnertube(endpoint, key, client, extraBody, headers) {
    const body = Object.assign({
      context: { client: Object.assign({
        hl: 'en', gl: 'US',
      }, client) },
      contentCheckOk: true,
      racyCheckOk: true,
    }, extraBody || {});
    const url = `https://www.youtube.com/youtubei/v1/${endpoint}?key=${key}&prettyPrint=false`;
    const reqHeaders = Object.assign({ 'Content-Type': 'application/json' }, headers || {});

    // 1) via GM (a via normal)
    try {
      const res = await gmRequest('POST', url, { headers: reqHeaders, data: JSON.stringify(body) });
      return JSON.parse(res.responseText);
    } catch (gmErr) {
      if (/not allowed|permission|blocked|connect/i.test(gmErr.message || '') || gmErr.status === 0) {
        gmErr.__ytConnectBlocked = true;
      }
      // 2) fetch direto (caso o CORS permita — nem sempre)
      try {
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (resp.ok) return await resp.json();
        throw new Error('fetch HTTP ' + resp.status);
      } catch (fetchErr) {
        throw markConnectBlocked(gmErr);
      }
    }
  }

  // Converte "1:48" / "1:07:33" em segundos.
  function ytParseDuration(text) {
    if (!text) return null;
    const parts = String(text).trim().split(':').map((n) => parseInt(n, 10) || 0);
    if (!parts.length || parts.every((n) => n === 0)) return null;
    let s = 0;
    for (const p of parts) s = s * 60 + p;
    return s;
  }

  // Pesquisa no YouTube e devolve vídeos { videoId, title, channel, durationSec, isTopic }.
  // Devolve também o visitorData (necessário em alguns pedidos de player).
  async function ytSearch(query) {
    const data = await ytInnertube('search', YT_WEB_KEY, { clientName: 'WEB', clientVersion: '2.20240101.00.00' }, { query });
    const visitorData = (data.responseContext || {}).visitorData || null;
    const results = [];
    (function walk(o) {
      if (!o || typeof o !== 'object') return;
      if (Array.isArray(o)) { o.forEach(walk); return; }
      if (o.videoRenderer) {
        const v = o.videoRenderer;
        const title = ((v.title || {}).runs || []).map((r) => r.text || '').join('') || '';
        const channel = ((v.ownerText || {}).runs || []).map((r) => r.text || '').join('') || '';
        const len = ytParseDuration((v.lengthText || {}).simpleText);
        if (v.videoId && title) {
          results.push({ videoId: v.videoId, title, channel, durationSec: len, isTopic: /-\s*Topic$/i.test(channel) });
        }
      }
      Object.values(o).forEach(walk);
    })(data);
    return { results, visitorData };
  }

  // Escolhe o melhor resultado: preferência ao canal "Topic" com duração
  // próxima da faixa original; senão, o primeiro com duração plausível.
  function ytPickBest(results, track) {
    const durSec = track && track.full_duration
      ? Math.round(track.full_duration / 1000)
      : (track && track.duration ? Math.round(track.duration / 1000) : null);

    const scored = results.map((r) => {
      let score = 0;
      if (r.isTopic) score += 40;
      if (durSec && r.durationSec) {
        const diff = Math.abs(r.durationSec - durSec);
        if (diff <= 5) score += 50;
        else if (diff <= 15) score += 30;
        else if (diff <= durSec * 0.25) score += 10;
        else score -= 60;
      }
      if (!r.durationSec) score -= 20;
      return { r, score };
    }).sort((a, b) => b.score - a.score);

    const best = scored[0];
    return best && best.score > 0 ? best.r : null;
  }

  // Obtém o formato de áudio (itag 140 m4a / 251 opus) de um vídeo via
  // client ANDROID — devolve URLs diretos sem cifra. Tenta várias versões
  // de client (o YouTube bloqueia versões antigas de vez em quando) e usa o
  // visitorData recolhido na pesquisa quando disponível.
  const YT_PLAYER_CLIENTS = [
    { name: 'ANDROID', ver: '20.12.43', key: 'AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w' },
    { name: 'ANDROID', ver: '20.11.52', key: 'AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w' },
    { name: 'ANDROID', ver: '21.10.35', key: 'AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w' },
    { name: 'IOS', ver: '20.10.4', key: 'AIzaSyB-63vPrdThhKuerbB2N_l7Kwwcxj6yUAc' },
  ];

  async function ytGetAudioFormat(videoId, visitorData) {
    let lastErr = null;
    for (const c of YT_PLAYER_CLIENTS) {
      try {
        const client = { clientName: c.name, clientVersion: c.ver, hl: 'en', gl: 'US' };
        if (c.name === 'ANDROID') client.androidSdkVersion = 30;
        if (visitorData) client.visitorData = visitorData;
        const ua = c.name === 'ANDROID'
          ? `com.google.android.youtube/${c.ver} (Linux; U; Android 11) gzip`
          : `com.google.ios.youtube/${c.ver} (iPhone14,3; U; CPU iOS 15_6 like Mac OS X)`;
        const data = await ytInnertube('player', c.key, client, { videoId }, { 'User-Agent': ua });

        const status = (data.playabilityStatus || {}).status;
        if (status !== 'OK') { lastErr = new Error('YT player status: ' + status); continue; }
        const fmts = ((data.streamingData || {}).adaptiveFormats || []).filter((f) => f && f.url);
        const audio = fmts.filter((f) => (f.mimeType || '').includes('audio'));
        if (!audio.length) { lastErr = new Error('YT sem formatos de áudio'); continue; }
        const order = [140, 251, 139, 250, 249, 599, 600];
        const pick = order.map((itag) => audio.find((f) => f.itag === itag)).find(Boolean) || audio[0];
        return { url: pick.url, mime: pick.mimeType || 'audio/mp4', itag: pick.itag, bitrate: pick.bitrate };
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error('YT player falhou');
  }

  // Lê cookies reais do YouTube (se o utilizador já visitou o site e o
  // Tampermonkey permitir GM_cookie) — ajuda nos casos em que o googlevideo
  // pede cookies (UE/GDPR).
  async function ytGetCookies() {
    try {
      if (typeof GM_cookie === 'undefined' || !GM_cookie.list) return null;
      const cookies = await new Promise((resolve, reject) => {
        GM_cookie.list({ domain: '.youtube.com' }, (cookies, error) => {
          if (error) reject(error); else resolve(cookies || []);
        });
      });
      const parts = cookies
        .filter((c) => c && c.name && c.value)
        .map((c) => `${c.name}=${c.value}`);
      return parts.length ? parts.join('; ') : null;
    } catch (e) {
      return null;
    }
  }

  // Descarrega o áudio do googlevideo. Tenta por várias vias:
  // GM sem cookies → GM com cookie fixo → GM com cookies reais → fetch.
  async function ytDownloadAudio(url) {
    const mkOpts = (extra) => ({
      responseType: 'blob',
      headers: Object.assign({ 'User-Agent': YT_ANDROID_UA, 'Range': 'bytes=0-' }, extra || {}),
    });
    const attempts = [
      () => gmRequest('GET', url, mkOpts()),
      () => gmRequest('GET', url, mkOpts({ 'Cookie': YT_COOKIE_FALLBACK })),
    ];
    for (const attempt of attempts) {
      try {
        const res = await attempt();
        if (res.response && res.response.size > 0) return res.response;
      } catch (e) { /* próxima tentativa */ }
    }
    // cookies reais
    const realCookie = await ytGetCookies();
    if (realCookie) {
      try {
        const res = await gmRequest('GET', url, mkOpts({ 'Cookie': realCookie }));
        if (res.response && res.response.size > 0) return res.response;
      } catch (e) { /* próxima */ }
    }
    // fetch direto (CORS pode funcionar para alguns URLs)
    try {
      const resp = await fetch(url, { headers: { 'User-Agent': YT_ANDROID_UA, 'Range': 'bytes=0-' } });
      if (resp.ok) return await resp.blob();
    } catch (e) { /* falhou */ }
    throw new Error('HTTP 403 no áudio do YouTube (bloqueado pelo servidor).');
  }

  // Constrói a query de pesquisa a partir da faixa/URL.
  function buildSearchQueries(track, trackUrl) {
    const clean = (s) => String(s || '')
      .replace(/\([^)]*\)/g, ' ')
      .replace(/[\[\]{}\-_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    let artist = track && track.user ? (track.user.username || track.user.permalink || '') : '';
    let title = track && track.title ? track.title : '';
    if (!artist || !title) {
      const parts = (trackUrl || '').replace('https://soundcloud.com/', '').replace(/^\/+|\/+$/g, '').split('/');
      if (!artist && parts[0]) artist = parts[0];
      if (!title && parts[1]) title = parts[1];
    }
    const q = [];
    if (artist) q.push(clean(`${artist} ${title}`));
    if (artist) q.push(clean(`${title} ${artist}`));
    if (title) q.push(clean(title));
    if (title) q.push(clean(`${title} official audio`));
    return [...new Set(q.filter(Boolean))];
  }

  // Fluxo completo do YouTube: pesquisa (várias queries) → escolhe → formato → blob.
  async function fetchTrackFromYouTube(track, trackUrl) {
    const queries = buildSearchQueries(track, trackUrl);
    if (!queries.length) return null;
    let visitorData = null;
    for (const query of queries) {
      try {
        const { results, visitorData: vd } = await ytSearch(query);
        if (vd) visitorData = vd;
        const best = ytPickBest(results, track);
        if (!best) continue;
        const fmt = await ytGetAudioFormat(best.videoId, visitorData);
        if (!fmt) continue;
        const blob = await ytDownloadAudio(fmt.url);
        return { blob, title: best.title, mime: fmt.mime, source: 'YouTube' };
      } catch (e) {
        console.warn('[SC YT] falhou para query "' + query + '":', e && e.message);
        if (e.__ytConnectBlocked) throw Object.assign(new Error('YouTube bloqueado pelo gestor de scripts (@connect não ativado — reinstala o script e aceita as permissões)'), { __ytConnectBlocked: true });
      }
    }
    return null;
  }

  // ---------- Fallback: Audius ----------
  // Plataforma de música aberta, sem DRM e com API pública — os streams são
  // ficheiros de áudio diretos (mp3/m4a). Ideal como segunda fonte.

  async function audiusGetHost() {
    const res = await gmRequest('GET', 'https://api.audius.co');
    const data = JSON.parse(res.responseText);
    return (data.data && data.data[0]) || 'https://api.audius.co';
  }

  // Pesquisa faixas no Audius; devolve a melhor correspondência pelo título.
  async function audiusSearch(host, track, trackUrl) {
    const queries = buildSearchQueries(track, trackUrl);
    if (!queries.length) return null;
    for (const q of queries) {
      const res = await gmRequest('GET', `${host}/v1/tracks/search?query=${encodeURIComponent(q)}&app_name=sc-fb-downloader`);
      const data = JSON.parse(res.responseText);
      const items = (data.data || []).filter((t) => t && t.id && t.title);
      if (!items.length) continue;

      const wantTitle = (track && track.title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const wantDur = track && (track.full_duration || track.duration)
        ? Math.round((track.full_duration || track.duration) / 1000) : null;

      const scored = items.map((t) => {
        let score = 0;
        const title = (t.title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        if (wantTitle && (title.includes(wantTitle.slice(0, 12)) || wantTitle.includes(title.slice(0, 12)))) score += 50;
        if (wantDur && t.duration) {
          const diff = Math.abs(t.duration - wantDur);
          if (diff <= 10) score += 40;
          else if (diff <= 30) score += 20;
          else score -= 40;
        }
        return { t, score };
      }).sort((a, b) => b.score - a.score);

      const best = scored[0];
      if (best && best.score > 20) return best.t;
    }
    return null;
  }

  async function fetchFromAudius(track, trackUrl) {
    try {
      const host = await audiusGetHost();
      const found = await audiusSearch(host, track, trackUrl);
      if (!found) return null;
      const streamUrl = `${host}/v1/tracks/${found.id}/stream?app_name=sc-fb-downloader`;
      const res = await gmRequest('GET', streamUrl, { responseType: 'blob' });
      if (!res.response || !res.response.size) return null;
      const ct = (res.responseHeaders || '').match(/content-type:\s*([^;\r\n]+)/i);
      const mime = ct ? ct[1].trim().toLowerCase() : 'audio/mpeg';
      return { blob: res.response, title: found.title || 'faixa', mime, source: 'Audius' };
    } catch (e) {
      console.warn('[SC Audius]', e && e.message);
      return null;
    }
  }

  // ---------- Fallback: Internet Archive ----------
  // Arquivo aberto com API; muitas músicas estão lá como mp3 diretos.

  async function fetchFromArchiveOrg(track, trackUrl) {
    try {
      const queries = buildSearchQueries(track, trackUrl);
      if (!queries.length) return null;
      for (const q of queries) {
        const searchUrl = 'https://archive.org/advancedsearch.php?q=' + encodeURIComponent(
          `title:("${q}") AND mediatype:audio`
        ) + '&fl[]=identifier&fl[]=title&rows=8&output=json';
        const res = await gmRequest('GET', searchUrl);
        const data = JSON.parse(res.responseText);
        const docs = ((data.response || {}).docs || []);
        for (const doc of docs) {
          if (!doc.identifier) continue;
          try {
            const meta = await gmRequest('GET', `https://archive.org/metadata/${encodeURIComponent(doc.identifier)}`);
            const md = JSON.parse(meta.responseText);
            const files = (md.files || []).filter((f) => /^audio\//.test(f.format || '') && /\.(mp3|m4a)$/i.test(f.name || ''));
            if (!files.length) continue;
            const file = files.find((f) => /\.mp3$/i.test(f.name)) || files[0];
            const dl = await gmRequest('GET', `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${encodeURIComponent(file.name)}`, { responseType: 'blob' });
            if (dl.response && dl.response.size > 0) {
              return { blob: dl.response, title: doc.title || doc.identifier, mime: 'audio/mpeg', source: 'Internet Archive' };
            }
          } catch (e) { /* tenta o próximo documento */ }
        }
      }
      return null;
    } catch (e) {
      console.warn('[SC Archive]', e && e.message);
      return null;
    }
  }

  // ---------- Fonte online auxiliar ----------
  // Serviço que consegue algumas faixas protegidas porque o servidor dele
  // resolve o URL da SC e devolve um token de download assinado. Fluxo:
  //   1) sessão inicial (cookies)
  //   2) pedido do token de download
  //   3) download do mp3

  async function sseGetDownload(trackUrl) {
    const res = await gmRequest('GET', `https://www.klickaud.org/worker_sse.php?url=${encodeURIComponent(trackUrl)}`, {
      headers: { 'Referer': 'https://www.klickaud.org/download.php', 'Accept': 'text/event-stream' },
    });
    return res.responseText;
  }

  function parseSseDownloadUrl(sse) {
    const m = String(sse).match(/"download_url":"([^"]+)"/);
    return m ? m[1].replace(/\\u0026/g, '&') : null;
  }

  async function fetchFromOnlineSource(trackUrl) {
    if (!trackUrl) return null;
    try {
      // 1) sessão (cookies) — com UA de browser e referer
      await gmRequest('GET', 'https://www.klickaud.org/en15/', {
        headers: { 'Referer': 'https://www.klickaud.org/' },
      });
      // 2) pedir o download_url
      const sse = await sseGetDownload(trackUrl);
      const dlUrl = parseSseDownloadUrl(sse);
      if (!dlUrl) return null;
      // 3) descarregar o mp3 (referer exigido)
      const res = await gmRequest('GET', dlUrl, {
        responseType: 'blob',
        headers: { 'Referer': 'https://www.klickaud.org/download.php' },
      });
      if (!res.response || !res.response.size) return null;
      const nameMatch = dlUrl.match(/[?&]name=([^&]+)/);
      const fname = nameMatch ? decodeURIComponent(nameMatch[1]) : 'faixa';
      const ct = (res.responseHeaders || '').match(/content-type:\s*([^;\r\n]+)/i);
      const mime = ct ? ct[1].trim().toLowerCase() : 'audio/mpeg';
      return {
        blob: res.response,
        // limpa o nome: remove sufixos de serviço e a palavra "klickaud"
        title: fname
          .replace(/\s*\([^)]*\)\s*$/i, '')
          .replace(/_KLICKAUD\.mp3$/i, '')
          .replace(/klickaud/gi, '')
          .replace(/[_\-]+/g, ' ')
          .trim(),
        mime,
        source: '', // anónimo: sem sufixo no nome do ficheiro nem no alerta
      };
    } catch (e) {
      console.warn('[SC fonte auxiliar]', e && e.message);
      return null;
    }
  }

  // Tenta as fontes alternativas por ordem e devolve a primeira que resultar.
  // Recolhe também o motivo de cada falha para diagnóstico na mensagem final.
  async function fetchFromAlternatives(track, trackUrl) {
    const reasons = [];
    const trySource = async (name, fn) => {
      try {
        const r = await fn();
        if (r) return r;
        reasons.push(name + ': sem resultado');
      } catch (e) {
        reasons.push(name + ': ' + (e && e.message ? e.message.slice(0, 80) : 'erro'));
      }
      return null;
    };
    let r = await trySource('YouTube', () => fetchTrackFromYouTube(track, trackUrl));
    if (r) return r;
    r = await trySource('CDN', () => fetchFromOnlineSource(trackUrl));
    if (r) return r;
    r = await trySource('Audius', () => fetchFromAudius(track, trackUrl));
    if (r) return r;
    r = await trySource('Internet Archive', () => fetchFromArchiveOrg(track, trackUrl));
    if (r) return r;
    const err = new Error('Nenhuma fonte alternativa resultou: ' + reasons.join(' | '));
    err.altReasons = reasons;
    throw err;
  }

  // Tenta obter o título da faixa a partir do DOM (atributo title dos links
  // costuma ter o nome completo), subindo a partir do botão like.
  function findTrackTitleNearButton(likeBtn) {
    let el = likeBtn;
    for (let i = 0; i < 8 && el; i++) {
      const link = el.querySelector
        ? el.querySelector('a[title], .trackItem__title a, .soundTitle__title a, [class*="title"] a[href]')
        : null;
      if (link) {
        const t = link.getAttribute('title') || (link.textContent || '').trim();
        if (t && t.length > 1 && t.toLowerCase() !== 'play') return t;
      }
      el = el.parentElement;
    }
    return null;
  }

  // Wrapper de extras por faixa — agora inserido como IRMÃO REAL do
  // .sc-button-group nativo, logo a seguir a ele no DOM, em fluxo normal
  // (nunca position:fixed/absolute, nunca dentro do grupo gerido pelo
  // React). Isto resolve o "desconfigurar a página": antes, os extras
  // eram uma camada `position:fixed` à parte, com a posição recalculada a
  // partir de getBoundingClientRect() do grupo — em listas com scroll ou
  // quando o React re-renderizava o grupo (like/repost/share/more), havia
  // sempre um frame de atraso entre o grupo se mover e o overlay
  // acompanhar, o que fazia os botões saltarem e sobreporem-se ao "More"
  // e aos outros botões nativos. Como irmão no fluxo normal, o browser
  // trata o posicionamento sozinho (flexbox), sem qualquer cálculo nosso,
  // e nunca fica dessincronizado.
  //
  // group (elemento .sc-button-group nativo) -> wrapper .sc-fb-track-extras
  const trackExtrasByGroup = new WeakMap();

  function getOrCreateExtrasForGroup(group) {
    let extras = trackExtrasByGroup.get(group);
    if (extras && extras.isConnected && extras.previousElementSibling === group) {
      return extras;
    }
    // se existir mas ficou órfão ou desalinhado (grupo foi recriado pelo
    // React), remove o antigo e cria de novo já no sítio certo
    if (extras && extras.isConnected) extras.remove();

    extras = document.createElement('span');
    extras.className = 'sc-fb-track-extras';
    group.insertAdjacentElement('afterend', extras);
    trackExtrasByGroup.set(group, extras);
    return extras;
  }

  // Corre periodicamente (via healNativeWidgets) para apanhar grupos cujo
  // .sc-fb-track-extras tenha sido removido ou desalinhado por uma
  // re-renderização do React que não disparou o MutationObserver principal
  // a tempo (ex.: o grupo inteiro foi substituído por um nó novo).
  function reconcileTrackExtras() {
    document.querySelectorAll(
      '.sound__soundActions .sc-button-group, .listenEngagement__actions .sc-button-group, ' +
      '.trackItem__actions .sc-button-group, .compactTrackList__item .sc-button-group'
    ).forEach((group) => {
      if (group.closest('.playControls')) return;
      // Mesma ressalva de attachTrackExtraButtons: o cabeçalho de álbum/
      // playlist não tem like quando a playlist é tua — não bloquear a
      // auto-cura nesse caso, ou o "Baixar todas" nunca reaparece após
      // uma re-renderização da SC nas tuas próprias playlists/álbuns.
      const isOwnSetHeader = group.closest('.listenEngagement__actions') && !isSingleTrackPage();
      if (!isOwnSetHeader && !group.querySelector('.sc-button-like')) return;
      const extras = trackExtrasByGroup.get(group);
      if (!extras || !extras.isConnected || extras.previousElementSibling !== group) {
        attachTrackExtraButtons();
      }
    });
  }

  // ---------- Download de capas (artworks) ----------
  //
  // Botão discreto (só opacidade 0→1 no hover) no canto da capa de cada
  // faixa/set, fora do player. A SoundCloud desenha a capa como um <span>
  // com background-image inline (sc-artwork), tipicamente em resolução
  // pequena (-t120x120/-t200x200/etc.) — subimos sempre para -t500x500,
  // que é a maior variante disponível de forma consistente na CDN da SC
  // para artworks (originais maiores exigiriam accesso à API por faixa,
  // o que aqui não compensa só para uma imagem).

  // Ícone de CAPA estilo SoundCloud (traço fino, currentColor — combina
  // com os ícones nativos da barra). Moldura de imagem + sol + montanha,
  // com uma setinha de download discreta no canto.
  const ARTWORK_ICON_SVG = `
    <svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
      <rect x="2.25" y="2.5" width="11.5" height="11" rx="2"/>
      <circle cx="5.9" cy="5.6" r="1.05"/>
      <path d="M4.7 11.2 7.1 8.2l1.9 2.1 1.3-1.5 1.9 2.3"/>
      <path d="M11.6 2.6v2.4"/>
      <path d="M10.4 3.9l1.2 1.2 1.2-1.2"/>
    </svg>
  `;

  function upscaleArtworkUrl(url) {
    if (!url) return null;
    // preserva qualquer query string (?xd=true etc.) e mexe só no caminho
    const qIdx = url.indexOf('?');
    const qs = qIdx >= 0 ? url.slice(qIdx) : '';
    const base = qIdx >= 0 ? url.slice(0, qIdx) : url;
    const extMatch = base.match(/\.(jpe?g|png)$/i);
    if (!extMatch) return url; // não parece uma imagem da CDN — devolve como está
    const ext = extMatch[1].toLowerCase();
    // remove «sufixo de tamanho + extensão» (-t200x200.jpg, -200x200.jpg,
    // -large.jpg, -badge.jpg, -small, -tiny, -original, -crop…) e apõe
    // -t500x500 (a maior variante disponível de forma consistente na CDN da
    // SC para artworks). Sem sufixo, remove apenas a extensão.
    let cleaned = base.replace(/-(t\d+x\d+|t\d+|\d+x\d+|large|badge|small|tiny|original|crop)\.(jpe?g|png)$/i, '');
    if (cleaned === base) {
      cleaned = base.replace(/\.(jpe?g|png)$/i, '');
    }
    return `${cleaned}-t500x500.${ext}${qs}`;
  }

  // Extrai um URL http(s) de um valor CSS de background-image, ignorando
  // 'none', data-URIs (placeholders) e gradientes.
  function backgroundImageUrl(cssValue) {
    if (!cssValue || cssValue === 'none') return null;
    const match = String(cssValue).match(/url\(\s*(?:"|')?(.*?)(?:"|')?\s*\)/i);
    if (!match) return null;
    const url = match[1].trim();
    if (!/^https?:\/\//i.test(url)) return null;
    return url;
  }

  // Novo markup da SC (2025+): a capa é renderizada em dois níveis —
  //   <div class="image ... sc-artwork">            ← contentor, SEM background
  //     <span class="... sc-artwork image__full"    ← o span que tem o
  //       style="background-image: url(...)">           background-image inline
  // O extractor antigo parava no contentor e nunca chegava ao span interior.
  // Este extractor tenta: o próprio elemento → o span .image__full → qualquer
  // descendente com background inline → computedStyle (legado).
  function extractArtworkUrl(el) {
    if (!el) return null;

    let url = backgroundImageUrl(el.style && el.style.backgroundImage);
    if (url) return url;

    // markup novo (2 níveis): o background vive no .image__full interior
    const full = el.querySelector('.image__full');
    if (full) {
      url = backgroundImageUrl(full.style && full.style.backgroundImage);
      if (url) return url;
    }

    // qualquer outro descendente com background-image inline
    for (const d of el.querySelectorAll('[style*="background-image"], [style*="backgroundImage"]')) {
      url = backgroundImageUrl(d.style && d.style.backgroundImage);
      if (url) return url;
    }

    // contextos antigos (ex: mini-player) podem definir o fundo via CSS de
    // classe em vez de inline — computedStyle apanha esse caso também.
    url = backgroundImageUrl(getComputedStyle(el).backgroundImage);
    if (url) return url;

    return null;
  }

  // Para <img> (alguns layouts renderizam a capa como imagem): currentSrc/src,
  // srcset (último candidato costuma ser o de maior resolução) e data-src.
  function extractImgUrl(img) {
    if (!img) return null;
    const src = img.currentSrc || img.src || img.getAttribute('src') || '';
    if (/^https?:\/\//i.test(src)) return src;
    const srcset = img.getAttribute('srcset') || img.getAttribute('data-srcset') || '';
    if (srcset) {
      const urls = srcset
        .split(',')
        .map((s) => s.trim().split(/\s+/)[0])
        .filter((u) => /^https?:\/\//i.test(u));
      if (urls.length) return urls[urls.length - 1];
    }
    const lazy = img.getAttribute('data-src') || img.getAttribute('data-original') || img.getAttribute('data-url');
    return lazy && /^https?:\/\//i.test(lazy) ? lazy : null;
  }

  // Varre um scope à procura de qualquer capa (span com background, .image__full,
  // .sc-artwork, elementos com background inline ou <img>). Devolve o primeiro
  // URL válido encontrado, sem depender de classes específicas do layout.
  function findArtworkUrlInScope(scope) {
    if (!scope) return null;
    const candidates = scope.querySelectorAll(
      '.image__full, .sc-artwork, [style*="background-image"], [style*="backgroundImage"], img'
    );
    for (const el of candidates) {
      const url = el.tagName === 'IMG' ? extractImgUrl(el) : extractArtworkUrl(el);
      if (url) return url;
    }
    // o próprio scope pode ser a capa (ex: badge que É um span com background)
    return extractArtworkUrl(scope);
  }

  // Só queremos o botão na capa GRANDE de cabeçalho da página de uma
  // faixa/set que estejamos a ver (ex: soundcloud.com/artista/faixa),
  // nunca em listas — feed/stream, Curtidas, playlists (linhas dentro de
  // uma playlist), notificações, resultados de pesquisa, "Faixas
  // relacionadas", avatar no topo/menu, etc. Todas essas usam a mesma
  // classe .sc-artwork, por isso filtramos por CONTEXTO (o elemento estar
  // dentro de uma lista/linha) e não só pela classe.
  const ARTWORK_LIST_CONTEXT_SELECTOR = [
    '.soundList', '.trackList', '.compactTrackList', '.stream', '.lazyLoadingList',
    '.userStream', '.notifications', '.searchList', '.chartTracks', '.similarTracks',
    '.sidebarModule__list', '.relatedTracks', '.playlist', '.tracklistItem',
    '.trackItem', '.sound__body', '.soundBadge__list', 'ul', 'li',
    '.messageList', '.conversation',
  ].join(', ');

  function isMainHeroArtwork(el) {
    // A capa "hero" de uma página de faixa/set é grande (SoundCloud
    // renderiza-a normalmente a 300x300 ou maior) e vive fora de qualquer
    // container de lista/linha. Thumbnails em listas são bastante mais
    // pequenas (60-160px tipicamente), por isso o tamanho serve de
    // segunda confirmação além do contexto DOM.
    if (el.closest(ARTWORK_LIST_CONTEXT_SELECTOR)) return false;
    const rect = el.getBoundingClientRect();
    const size = Math.max(rect.width, rect.height);
    if (size < 200) return false;
    return true;
  }

  function findArtworkNodes() {
    // .sc-artwork é o span com background-image; filtramos os que estão
    // dentro do player (já têm o botão de download da faixa a tocar
    // acessível de outra forma, e mexer ali arriscaria desalinhar o
    // .playbackSoundBadge__avatar), os que ainda não têm imagem carregada,
    // os que são AVATARES DE UTILIZADOR (perfil, cabeçalho, listas de
    // seguidores/mútuos) em vez de capas de faixa/set, e — o mais
    // importante — qualquer capa que não seja a capa GRANDE de cabeçalho
    // da página que estás mesmo a ver (nada em listas: Curtidas, feed,
    // playlists, notificações, pesquisa, etc.).
    return [...document.querySelectorAll('.sc-artwork')].filter((el) => {
      if (el.closest('.playControls')) return false;
      if (el.closest('.sc-fb-artwork-btn')) return false;
      if (el.closest('.sc-fb-profile-tools')) return false;
      if (el.closest('.userBadge, .profileHeader, .infoStats, .userAvatarBadge')) return false;
      if (el.closest('.sc-fb-user, #sc-mutual-list, #sc-fb-panel')) return false;
      if (el.closest('a[href*="/following"], a[href*="/followers"]')) return false;
      // Novo markup da SC: a capa grande é <div class="image ... sc-artwork">
      // com o span <span class="... sc-artwork image__full"> lá dentro. O
      // contentor também tem a classe .sc-artwork — saltamo-lo para o botão
      // ficar só no elemento interior (que é o que tem o background), senão
      // apareciam dois botões sobrepostos.
      if (el.querySelector('.sc-artwork')) return false;
      if (!extractArtworkUrl(el)) return false;
      if (!isMainHeroArtwork(el)) return false;
      return true;
    });
  }

  async function downloadArtwork(url, filenameHint, btn, keepIcon) {
    const original = btn.innerHTML;
    btn.disabled = true;
    setBtnLoading(btn, keepIcon);
    try {
      const res = await gmRequest('GET', url, { responseType: 'blob' });
      const blob = res.response;
      const ext = (url.match(/\.(jpg|jpeg|png)(?:\?|$)/i) || [, 'jpg'])[1].toLowerCase();
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = `${sanitizeFilename(filenameHint || 'capa')}.${ext}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
      setBtnSuccess(btn, original, keepIcon);
    } catch (e) {
      alert(`Não consegui transferir esta capa. Erro: ${e.message}`);
      console.error('[SC Artwork Download]', e);
      setBtnError(btn, original);
    }
  }

  function guessArtworkFilename(artworkEl, imgUrl) {
    const trackUrl = findTrackUrlNearButton(artworkEl);
    if (trackUrl) {
      const parts = trackUrl.replace('https://soundcloud.com/', '').split('/');
      if (parts.length === 2) return `${parts[0]} - ${parts[1]}`;
    }
    // páginas de álbum/playlist (…/user/sets/nome): usa o nome do conjunto
    const pathParts = location.pathname.replace(/^\/|\/$/g, '').split('/');
    if (pathParts.length === 3 && pathParts[1] === 'sets' && pathParts[2]) {
      return `${pathParts[0]} - ${pathParts[2]}`;
    }
    // último recurso: usa o slug do próprio ficheiro na CDN
    const slugMatch = imgUrl.match(/artworks-([^/-]+)/);
    return slugMatch ? `capa-${slugMatch[1]}` : 'capa';
  }

  // ---------- Download de banners de perfil (nas listas do painel) ----------
  //
  // Nas listas do painel (não te seguem / não segues / mútuos) cada
  // utilizador tem um botão 🖼 que transfere o BANNER do perfil dele
  // (visual_url, a imagem grande de fundo do perfil) — não a foto de
  // perfil (avatar_url). O avatar continua a aparecer só como miniatura,
  // sem botão de download próprio.

  function upscaleVisualUrl(url) {
    if (!url) return null;
    // visual_url normalmente já vem em alta resolução (-t1240x260 ou
    // -original), mas garantimos a maior variante consistente disponível
    return url.replace(/-(t\d+x\d+|large|badge|small|tiny|crop)\.(jpg|png)/i, '-t1240x260.$2');
  }

  async function downloadProfileBanner(user, btn, keepIcon) {
    const rawUrl = user.visual_url;
    if (!rawUrl) return;
    const url = upscaleVisualUrl(rawUrl);
    const original = btn.innerHTML;
    btn.disabled = true;
    if (keepIcon) {
      btn.classList.add('sc-fb-dl-loading');
    } else {
      btn.innerHTML = '…';
    }
    try {
      const res = await gmRequest('GET', url, { responseType: 'blob' });
      const blob = res.response;
      const ext = (url.match(/\.(jpg|jpeg|png)(?:\?|$)/i) || [, 'jpg'])[1].toLowerCase();
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = `${sanitizeFilename(user.username || 'perfil')}-banner.${ext}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
    } catch (e) {
      alert(`Não consegui transferir o banner de ${user.username}. Erro: ${e.message}`);
      console.error('[SC Banner Download]', e);
    } finally {
      btn.disabled = false;
      btn.classList.remove('sc-fb-dl-loading');
      btn.innerHTML = original;
    }
  }

  const artworkBtnByNode = new WeakMap();

  function attachArtworkDownloadButtons() {
    findArtworkNodes().forEach((artEl) => {
      if (getComputedStyle(artEl).position === 'static') {
        artEl.style.position = 'relative';
      }

      let btn = artworkBtnByNode.get(artEl);
      if (btn && btn.isConnected && btn.parentElement === artEl) return;
      if (btn && btn.isConnected) btn.remove();

      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sc-fb-artwork-btn';
      btn.title = 'Transferir capa';
      btn.setAttribute('aria-label', 'Transferir capa');
      btn.innerHTML = `<div>${ARTWORK_ICON_SVG.trim()}</div>`;
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const rawUrl = extractArtworkUrl(artEl);
        if (!rawUrl) return;
        const upscaled = upscaleArtworkUrl(rawUrl);
        downloadArtwork(upscaled, guessArtworkFilename(artEl, upscaled), btn, true);
      });

      artEl.appendChild(btn);
      artworkBtnByNode.set(artEl, btn);
    });
  }


  // Só é "página de faixa individual" quando o URL tem 2 segmentos
  // (/artista/faixa) e não é uma lista. Álbuns e playlists vivem em
  // /artista/sets/nome (3 segmentos), mas alguns conjuntos aparecem com
  // URL de 2 segmentos — por isso também rejeitamos se a página tiver uma
  // lista de faixas (.trackList) que não seja só conteúdo lateral.
  function isSingleTrackPage() {
    const path = location.pathname.replace(/^\/|\/$/g, '');
    const parts = path.split('/');
    if (parts.length !== 2) return false;
    if (RESERVED_PATHS.has(parts[0]) || parts[1] === 'sets') return false;
    if (document.querySelector('.listenDetails__trackList, .trackList__list')) return false;
    return true;
  }

  function attachTrackExtraButtons() {
    const groups = document.querySelectorAll(
      '.sound__soundActions .sc-button-group, .listenEngagement__actions .sc-button-group, ' +
      '.trackItem__actions .sc-button-group, .compactTrackList__item .sc-button-group'
    );

    groups.forEach((group) => {
      if (group.closest('.playControls')) return;

      // O cabeçalho de álbuns/sets/playlists também tem um like em
      // .listenEngagement__actions, mas é o like DO CONJUNTO, não de uma
      // faixa. Em páginas de álbum/playlist usamos esse grupo para o botão
      // "Baixar todas" (nunca o download individual); em páginas de faixa
      // individual tratamos o grupo normalmente (é o da faixa hero).
      // IMPORTANTE: este ramo NÃO pode depender de existir um botão de
      // like — quando a playlist/álbum é TEU, a SC não mostra o like do
      // conjunto (não faz sentido gostares do teu próprio), e essa
      // ausência fazia o "Baixar todas" nunca aparecer nas tuas próprias
      // playlists/álbuns.
      if (group.closest('.listenEngagement__actions') && !isSingleTrackPage()) {
        attachDownloadAllButton(group);
        return;
      }

      const likeBtn = group.querySelector('.sc-button-like');
      if (!likeBtn) return;

      const trackUrl = findTrackUrlNearButton(likeBtn);
      const size = scButtonSizeFrom(likeBtn);
      const extras = getOrCreateExtrasForGroup(group);

      // Download
      let dlBtn = extras.querySelector('.sc-fb-download-btn');
      if (!dlBtn) {
        dlBtn = createDownloadButton(likeBtn);
        dlBtn.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          const url = findTrackUrlNearButton(likeBtn);
          if (!url) {
            alert('Não consegui identificar o URL desta faixa.');
            return;
          }
          downloadTrack(url, dlBtn, true);
        });
        extras.appendChild(dlBtn);
      } else {
        dlBtn.classList.toggle('sc-button-small', size === 'sc-button-small');
        dlBtn.classList.toggle('sc-button-medium', size === 'sc-button-medium');
      }

      // Download da capa da faixa — substitui o antigo botão de seleção
      let capaBtn = extras.querySelector('.sc-fb-cover-btn');
      if (!capaBtn) {
        capaBtn = createCoverDownloadButton(likeBtn);
        extras.appendChild(capaBtn);
      } else {
        capaBtn.classList.toggle('sc-button-small', size === 'sc-button-small');
        capaBtn.classList.toggle('sc-button-medium', size === 'sc-button-medium');
      }
    });
  }

  // ---------- Botão de baixar capa por faixa ----------
  // Substituiu o antigo botão de seleção de playlists: em cada faixa
  // (listas, álbuns, playlists) há agora um botão de capa que descarrega
  // a artwork dessa faixa, além do botão de download do áudio.

  function createCoverDownloadButton(refBtn) {
    const size = scButtonSizeFrom(refBtn);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `sc-fb-cover-btn sc-button sc-button-secondary ${size} sc-button-icon sc-button-responsive`;
    btn.title = 'Baixar capa';
    btn.setAttribute('aria-label', 'Baixar capa');
    btn.innerHTML = `<div>${ARTWORK_ICON_SVG.trim()}</div><span class="sc-button-label sc-visuallyhidden">Capa</span>`;
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      downloadCoverNearButton(refBtn, btn);
    });
    return btn;
  }

  // Encontra a capa da faixa na linha (sobe a partir do botão like) e baixa-a.
  async function downloadCoverNearButton(likeBtn, btn) {
    const artEl = findArtworkNearButton(likeBtn);
    if (!artEl) {
      alert('Não consegui encontrar a capa desta faixa.');
      return;
    }
    const rawUrl = extractArtworkUrl(artEl) || findArtworkUrlInScope(artEl);
    if (!rawUrl) {
      alert('Não consegui encontrar a capa desta faixa.');
      return;
    }
    const upscaled = upscaleArtworkUrl(rawUrl);
    const trackUrl = findTrackUrlNearButton(likeBtn);
    const hint = trackUrl
      ? trackUrl.replace('https://soundcloud.com/', '').split('/').join(' - ')
      : 'capa';
    await downloadArtwork(upscaled, hint, btn, true);
  }

  // Sobe na árvore à procura de um elemento de capa (.sc-artwork / .image /
  // com background-image) associado à linha da faixa.
  function findArtworkNearButton(likeBtn) {
    let el = likeBtn;
    for (let i = 0; i < 8 && el; i++) {
      const sel = el.querySelector ? el.querySelector('.sc-artwork, .image, [style*="background-image"], [style*="backgroundImage"], img') : null;
      if (sel) {
        const url = sel.tagName === 'IMG' ? extractImgUrl(sel) : (extractArtworkUrl(sel) || findArtworkUrlInScope(sel));
        if (url) return sel;
      }
      el = el.parentElement;
    }
    return null;
  }

  let uiAttachScheduled = false;
  function scheduleUiAttach() {
    if (uiAttachScheduled) return;
    uiAttachScheduled = true;
    requestAnimationFrame(() => {
      uiAttachScheduled = false;
      attachTrackExtraButtons();
      attachPlayerControlsOverlay();
      attachArtworkDownloadButtons();
    });
  }

  function watchForNewTracks() {
    const observer = new MutationObserver(() => scheduleUiAttach());
    observer.observe(document.body, { childList: true, subtree: true });
    scheduleUiAttach();
  }

  // ---------- Velocidade — botões estilo FL Studio (-2 / -1 / +1 / +2) ----------
  // Um botão pequeno (estilo do botão de download) que abre um popover com
  // 4 botões de incremento rápido:
  //   -2 / -1  →  reduzem a velocidade (passo grande / passo pequeno)
  //   +1 / +2  →  aumentam a velocidade (passo pequeno / passo grande)
  // "1" = passo pequeno (±0.05x), "2" = passo grande (±0.10x).
  //
  // O toggle de Pitch vive dentro do popover (Varispeed) — não há botão
  // separado na barra.
  //
  // Mexe diretamente no(s) elemento(s) <audio> que a SoundCloud usa para
  // tocar as faixas — incluindo os que estejam dentro de shadow DOM.
  // Shadow roots "closed" continuam invisíveis a qualquer script — isso não
  // tem forma de contornar.
  //
  // IMPORTANTE: a SoundCloud frequentemente cria os elementos <audio> via
  // `new Audio()` em memória, sem nunca os inserir na árvore do document —
  // um padrão comum em players (evita reflow/CSS). Um MutationObserver no
  // document.body NUNCA vê esses elementos, e os listeners de eventos em
  // fase de captura no `document` também não os apanham, porque a fase de
  // captura só percorre ancestrais reais no DOM — um <audio> nunca anexado
  // não tem ancestrais. Por isso metemos um hook direto no protótipo
  // HTMLMediaElement (ver installAudioElementHook, chamado logo no arranque
  // do script, antes de qualquer <audio> da SC ser criado) — é a única
  // forma fiável de garantir que apanhamos TODOS os elementos de áudio,
  // estejam ou não no DOM visível.

  const RATE_MIN = 0.5;
  const RATE_MAX = 2.0;
  const RATE_DEFAULT = 1.0;
  const RATE_STEP_SMALL = 0.05; // botões "1"
  const RATE_STEP_LARGE = 0.10; // botões "2"

  let currentRate = clampRate(GM_getValue(RATE_VALUE_KEY, RATE_DEFAULT));
  let pitchLocked = GM_getValue(PITCH_LOCK_KEY, true);

  let speedBtnEl = null;
  let speedPopoverEl = null;
  let speedReadoutEl = null;

  // ---------- Presets pré-definidos ----------
  // Valores calibrados pelos padrões mais usados/reconhecidos da comunidade:
  //  • Speed up  → 1.18x, tom mantido. Baixado de 1.25x propositadamente:
  //                com pitch TRANCADO o browser tem de esticar o áudio
  //                artificialmente (time-stretch), e isso introduz mais
  //                artefactos/distorção quanto maior o desvio da
  //                velocidade original — em 1.25x já é audível em vozes.
  //                1.18x mantém uma sensação nítida de "mais rápido" com
  //                um resultado bem mais limpo.
  //  • Nightcore → 1.25x, tom LIBERADO (sobe junto com a velocidade —
  //                este É o efeito, não um artefacto a corrigir, por
  //                isso não sofre do mesmo problema que o Speed up).
  //  • Slowed    → 0.80x, tom LIBERADO (desce junto com a velocidade).
  //  • Daycore   → 0.75x, tom LIBERADO (desce ~3 semitons abaixo).
  // NOTA: EQ/lo-fi/ganho/reverb via Web Audio API foram removidos —
  // createMediaElementSource() interferia com a gestão interna de stream
  // da SoundCloud (causava avanço automático de faixa e, em alguns casos,
  // travamento total sem tocar nada). Não vale o risco: o script mexe
  // apenas em playbackRate/preservesPitch, que são seguros e sempre foram
  // estáveis.
  const PRESETS = {
    speedup:   { key: 'speedup',   label: 'Speed up',  rate: 1.18, pitchLocked: true  },
    nightcore: { key: 'nightcore', label: 'Nightcore', rate: 1.25, pitchLocked: false },
    slowed:    { key: 'slowed',    label: 'Slowed',    rate: 0.80, pitchLocked: false },
    daycore:   { key: 'daycore',   label: 'Daycore',   rate: 0.75, pitchLocked: false },
  };
  let activePresetKey = null;

  // ---------- Aplicar preset ----------
  function applyPreset(key) {
    const p = PRESETS[key];
    if (!p) return;
    activePresetKey = key;
    currentRate = clampRate(p.rate);
    pitchLocked = p.pitchLocked;
    GM_setValue(RATE_VALUE_KEY, currentRate);
    GM_setValue(PITCH_LOCK_KEY, pitchLocked);
    applyRateToAllAudio();
    kickPitchPipeline();
    updateSpeedDisplays();
    updatePitchButtonVisual();
    updatePresetButtons();
  }

  function clearActivePreset() {
    activePresetKey = null;
    updatePresetButtons();
  }

  function clampRate(r) {
    const value = Number(r);
    if (!Number.isFinite(value)) return RATE_DEFAULT;
    return Math.min(RATE_MAX, Math.max(RATE_MIN, value));
  }

  // Arredonda para o múltiplo de `step` mais próximo (ex.: 0.05), evitando
  // o erro clássico de ponto flutuante (0.05 não é exato em binário) ao
  // passar por um número inteiro de passos primeiro e só depois voltar a
  // dividir. Usado para o fader "encaixar"/travar em saltos fixos em vez
  // de seguir o rato de forma totalmente contínua.
  function snapToStep(value, step) {
    const snapped = Math.round(value / step) * step;
    return clampRate(Math.round(snapped * 100) / 100);
  }

  // O setter de playbackRate é interceptado abaixo. Este WeakSet marca as
  // escritas feitas pelo próprio script para que o setter não chame
  // registerAudioElement() recursivamente. Sem esta guarda, qualquer escrita
  // em audio.playbackRate causava "Maximum call stack size exceeded" e podia
  // quebrar o player da SoundCloud.
  const playbackRateWriteGuard = new WeakSet();

  function writePlaybackRate(audio, value) {
    playbackRateWriteGuard.add(audio);
    try {
      audio.playbackRate = value;
    } finally {
      playbackRateWriteGuard.delete(audio);
    }
  }

  // Nalguns motores (sobretudo Chrome), o `preservesPitch` só é respeitado
  // de forma fiável se for definido ANTES de mexer no playbackRate — a
  // ordem inversa (rate primeiro, flag depois) é a causa mais provável do
  // toggle "não fazer nada" na versão anterior.
  function applyRateToElement(audio) {
    try {
      audio.preservesPitch = pitchLocked;
      audio.mozPreservesPitch = pitchLocked;
      audio.webkitPreservesPitch = pitchLocked;
      writePlaybackRate(audio, currentRate);
    } catch (e) {
      // alguns browsers/elementos podem não suportar estas props; ignora
    }
  }

  // --- descoberta e observação de <audio>, incluindo dentro de shadow DOM e desanexados ---

  const knownAudioEls = new Set();
  const observedShadowRoots = new WeakSet();

  function registerAudioElement(el) {
    if (!el || knownAudioEls.has(el)) { if (el) applyRateToElement(el); return; }
    knownAudioEls.add(el);
    applyRateToElement(el);
  }

  function watchShadowRoot(root) {
    if (observedShadowRoots.has(root)) return;
    observedShadowRoots.add(root);
    const obs = new MutationObserver((mutations) => {
      mutations.forEach((m) => {
        m.addedNodes.forEach((node) => {
          if (node.nodeType !== 1) return;
          if (node.tagName === 'AUDIO') registerAudioElement(node);
          scanForAudio(node);
        });
      });
    });
    obs.observe(root, { childList: true, subtree: true });
  }

  function scanForAudio(root) {
    if (root.shadowRoot) {
      watchShadowRoot(root.shadowRoot);
      scanForAudio(root.shadowRoot);
    }
    if (!root.querySelectorAll) return;
    root.querySelectorAll('audio').forEach(registerAudioElement);
    root.querySelectorAll('*').forEach((el) => {
      if (el.shadowRoot) {
        watchShadowRoot(el.shadowRoot);
        scanForAudio(el.shadowRoot);
      }
    });
  }

  function applyRateToAllAudio() {
    knownAudioEls.forEach((el) => {
      // já não filtramos por `el.isConnected` — muitos <audio> da SC nunca
      // chegam a ser inseridos no document, e continuam válidos e a tocar
      // mesmo "desanexados". Só descartamos se o próprio elemento reportar
      // erro (ver applyRateToElement).
      applyRateToElement(el);
    });
  }

  // "Kick": em alguns Chromes, mudar `preservesPitch` num <audio> que já
  // está a tocar não é aplicado ao pipeline de áudio imediatamente — só é
  // recalculado quando o playbackRate muda a seguir. Isto força esse
  // recálculo imediatamente após trocar o modo de pitch, em vez de esperar
  // pela próxima vez que alguém mexer na velocidade.
  function kickPitchPipeline() {
    knownAudioEls.forEach((audio) => {
      applyRateToElement(audio);
      const rate = audio.playbackRate;
      const nudged = rate > 1 ? rate - 0.0001 : rate + 0.0001;
      try { writePlaybackRate(audio, nudged); } catch (e) { /* ignora */ }
      requestAnimationFrame(() => {
        try { writePlaybackRate(audio, currentRate); } catch (e) { /* ignora */ }
      });
    });
  }

  // Hook direto no protótipo de HTMLMediaElement: apanha QUALQUER elemento
  // de áudio/vídeo assim que a página tenta reproduzi-lo ou definir o seu
  // playbackRate — mesmo que esse elemento nunca seja inserido no DOM.
  // É chamado uma única vez, o mais cedo possível (fora do init(), a correr
  // assim que o script carrega, graças a @run-at document-start), para
  // garantir que o patch já está montado antes da SC criar o seu primeiro
  // elemento de áudio.
  let audioHookInstalled = false;
  function installAudioElementHook() {
    if (audioHookInstalled) return;
    audioHookInstalled = true;

    try {
      const origPlay = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function (...args) {
        registerAudioElement(this);
        return origPlay.apply(this, args);
      };
    } catch (e) {
      console.warn('[SC Speed/Pitch] Não consegui interceptar HTMLMediaElement.play', e);
    }

    try {
      const rateDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'playbackRate');
      if (rateDesc && rateDesc.configurable && rateDesc.get && rateDesc.set) {
        Object.defineProperty(HTMLMediaElement.prototype, 'playbackRate', {
          configurable: true,
          enumerable: rateDesc.enumerable,
          get() { return rateDesc.get.call(this); },
          set(v) {
            // Escrita interna do script: apenas chama o setter nativo.
            if (playbackRateWriteGuard.has(this)) {
              return rateDesc.set.call(this, v);
            }
            // Escrita externa ( SoundCloud ou outro script ): regista o
            // elemento e mantém a velocidade configurada pelo utilizador,
            // sem entrar em recursão através de applyRateToElement().
            registerAudioElement(this);
            writePlaybackRate(this, currentRate);
          },
        });
      }
    } catch (e) {
      console.warn('[SC Speed/Pitch] Não consegui interceptar o setter de playbackRate', e);
    }

    // rede de segurança: eventos em fase de captura continuam úteis para
    // elementos que ESTEJAM no DOM (não têm o custo de override de setter)
    ['play', 'loadedmetadata', 'canplay', 'playing'].forEach((evt) => {
      document.addEventListener(evt, (e) => {
        if (e.target && e.target.tagName === 'AUDIO') registerAudioElement(e.target);
      }, true);
    });
  }

  function watchAudioForRateChanges() {
    const observer = new MutationObserver((mutations) => {
      mutations.forEach((m) => {
        m.addedNodes.forEach((node) => {
          if (node.nodeType !== 1) return;
          if (node.tagName === 'AUDIO') registerAudioElement(node);
          scanForAudio(node);
        });
      });
    });
    observer.observe(document.body, { childList: true, subtree: true });

    scanForAudio(document);

    // rede de segurança extra: alguns troços da SC repõem o playbackRate
    // sozinhos ao dar seek/buffer; reforçamos periodicamente (só nos
    // elementos já conhecidos, não volta a varrer o DOM todo).
    setInterval(applyRateToAllAudio, 1500);
  }

  // (ícone da nota removido a pedido — o botão de pitch fica só com texto)

  // A SoundCloud muda de vez em quando o nome exato do bloco de ações do
  // mini-player. .playControls__soundBadge é o WRAPPER (display:block,
  // largura fixa ~328px) que envolve .playbackSoundBadge — confirmado por
  // inspeção do DOM real. Inserir dentro/a seguir a .playbackSoundBadge
  // prende-nos DENTRO desse wrapper apertado (sem espaço livre próprio).
  // O espaço livre real da barra pertence ao pai desse wrapper,
  // .playControls__elements (display:flex, largura maior) — por isso
  // ancoramos como irmão do WRAPPER, não da badge em si.
  function findPlayerActionsContainer() {
    const badgeWrapper = document.querySelector('.playControls .playControls__soundBadge');
    if (badgeWrapper) return badgeWrapper;

    const badge = document.querySelector('.playControls .playbackSoundBadge');
    if (badge) return badge;

    const candidates = [
      '.playControls .playbackSoundBadge__actions',
      '.playControls .playbackSoundBadge__control',
      '.playControls .soundActions',
      '.playControls__inner .playbackSoundBadge__actions',
    ];
    for (const sel of candidates) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  // ---------- Download de capa + faixa diretamente no mini-player ----------
  //
  // Dois botões extra, na mesma pill do pitch/velocidade, que atuam sempre
  // sobre a faixa ATUALMENTE a tocar no mini-player (não a faixa sob o
  // rato, porque aqui não há "faixa sob o rato" — só a barra fixa).

  function findMiniPlayerBadge() {
    return document.querySelector('.playControls .playbackSoundBadge')
      || document.querySelector('.playControls .playControls__soundBadge')
      || document.querySelector('.playControls');
  }

  function findMiniPlayerTrackUrl() {
    const badge = findMiniPlayerBadge();
    if (!badge) return null;
    const links = badge.querySelectorAll('a[href]');
    for (const a of links) {
      const raw = a.getAttribute('href') || '';
      // em álbuns/playlists os links vêm com ?in=user/sets/nome — ignoramos
      const href = raw.split('#')[0].split('?')[0];
      const match = href.match(/^https?:\/\/soundcloud\.com\/([^\/]+)\/([^\/]+)$/)
        || href.match(/^\/([^\/]+)\/([^\/]+)$/);
      if (match && isTrackPath(match[1], match[2])) {
        return `https://soundcloud.com/${match[1]}/${match[2]}`;
      }
    }
    return null;
  }

  function findMiniPlayerArtworkUrl() {
    // Tenta os scopes do mais específico ao mais genérico (badge antigo,
    // contentor do badge novo, todo o .playControls) — a SC já usou
    // estruturas diferentes, por isso varremos todos à procura de uma capa.
    const scopes = [
      findMiniPlayerBadge(),
      document.querySelector('.playControls .playbackSoundBadge'),
      document.querySelector('.playControls .playControls__soundBadge'),
      document.querySelector('.playControls'),
    ];
    for (const scope of scopes) {
      if (!scope) continue;
      const url = findArtworkUrlInScope(scope);
      if (url) return url;
    }
    return null;
  }

  // Último recurso (rede): se o DOM não tiver a capa acessível (layout novo,
  // imagem ainda lazy a carregar, etc.), resolve a faixa atual via API e usa
  // o artwork_url dela. O resolve funciona para qualquer URL da SC — faixas,
  // sets, perfis — e é a mesma chamada que o download da faixa já usa.
  async function resolveCurrentTrackArtwork() {
    const trackUrl = findMiniPlayerTrackUrl();
    if (!trackUrl) return null;
    try {
      const clientId = await getClientId();
      const item = await resolveTrackWithFallbacks(trackUrl, clientId);
      if (!item) return null;
      if (item.kind === 'track') {
        return item.artwork_url ? upscaleArtworkUrl(item.artwork_url) : null;
      }
      if (item.kind === 'playlist' || item.kind === 'system-playlist') {
        const art = item.artwork_url
          || (item.tracks && item.tracks[0] && item.tracks[0].artwork_url);
        return art ? upscaleArtworkUrl(art) : null;
      }
      return null;
    } catch (e) {
      console.error('[SC Cover API fallback]', e);
      return null;
    }
  }

  function createMiniPlayerDownloadButtons() {
    const coverBtn = document.createElement('button');
    coverBtn.type = 'button';
    coverBtn.className = 'sc-fb-mini-dl-btn sc-fb-mini-dl-cover sc-button sc-button-secondary sc-button-small sc-button-icon sc-button-responsive';
    coverBtn.title = 'Baixar capa';
    coverBtn.setAttribute('aria-label', 'Baixar capa');
    coverBtn.innerHTML = `<div>${MINI_COVER_ICON_SVG.trim()}</div><span class="sc-button-label sc-visuallyhidden">Capa</span>`;
    coverBtn.addEventListener('click', async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();

      let rawUrl = findMiniPlayerArtworkUrl();

      // Se o DOM não expõe a capa (estrutura nova da SC), tenta pela API
      // antes de desistir — o botão mostra "…" enquanto resolve.
      if (!rawUrl) {
        const originalHTML = coverBtn.innerHTML;
        coverBtn.disabled = true;
        setBtnLoading(coverBtn, true);
        try {
          rawUrl = await resolveCurrentTrackArtwork();
        } finally {
          coverBtn.disabled = false;
          coverBtn.innerHTML = originalHTML;
        }
      }

      if (!rawUrl) {
        alert('Não consegui encontrar a capa da faixa atual.');
        return;
      }
      const upscaled = upscaleArtworkUrl(rawUrl);
      const trackUrl = findMiniPlayerTrackUrl();
      const hint = trackUrl
        ? trackUrl.replace('https://soundcloud.com/', '').split('/').join(' - ')
        : 'capa';
      downloadArtwork(upscaled, hint, coverBtn, true);
    });

    const trackBtn = document.createElement('button');
    trackBtn.type = 'button';
    trackBtn.className = 'sc-fb-mini-dl-btn sc-fb-download-btn sc-button sc-button-secondary sc-button-small sc-button-icon sc-button-responsive';
    trackBtn.title = 'Baixar música';
    trackBtn.setAttribute('aria-label', 'Baixar música');
    trackBtn.innerHTML = `<div>${MINI_DL_ICON_SVG.trim()}</div><span class="sc-button-label sc-visuallyhidden">Faixa</span>`;
    trackBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const url = findMiniPlayerTrackUrl();
      if (!url) {
        alert('Não consegui identificar a faixa atual.');
        return;
      }
      downloadTrack(url, trackBtn, true);
    });

    return { coverBtn, trackBtn };
  }

  // Pill com pitch+velocidade — inserida como IRMÃ REAL do bloco de ações
  // do mini-player (fluxo normal do documento, sem position:fixed), pela
  // mesma razão dos extras por faixa acima: evita cálculos de coordenadas
  // e dessincronismos quando a SC re-renderiza aquele bloco.
  let playerControlsOverlayEl = null;
  let miniPlayerCoverBtnEl = null;
  let miniPlayerTrackBtnEl = null;

  function getOrCreatePlayerControlsOverlay() {
    const actions = findPlayerActionsContainer();
    if (!actions) return null;

    if (
      playerControlsOverlayEl
      && playerControlsOverlayEl.isConnected
      && playerControlsOverlayEl.previousElementSibling === actions
    ) {
      return playerControlsOverlayEl;
    }

    if (playerControlsOverlayEl && playerControlsOverlayEl.isConnected) {
      playerControlsOverlayEl.remove();
    }

    const overlay = document.createElement('span');
    overlay.id = 'sc-fb-player-controls-overlay';
    actions.insertAdjacentElement('afterend', overlay);
    playerControlsOverlayEl = overlay;
    return overlay;
  }

  // Cria (uma única vez, ou de novo se a SC recriou o container) os botões
  // de pitch e velocidade dentro da pill.
  function attachPlayerControlsOverlay() {
    const overlay = getOrCreatePlayerControlsOverlay();
    if (!overlay) {
      closeSpeedPopover();
      return;
    }
    if (!miniPlayerCoverBtnEl || !miniPlayerCoverBtnEl.isConnected
      || !miniPlayerTrackBtnEl || !miniPlayerTrackBtnEl.isConnected) {
      const { coverBtn, trackBtn } = createMiniPlayerDownloadButtons();
      miniPlayerCoverBtnEl = coverBtn;
      miniPlayerTrackBtnEl = trackBtn;
      overlay.appendChild(coverBtn);
      overlay.appendChild(trackBtn);
    }
    if (!speedBtnEl || !speedBtnEl.isConnected) {
      speedBtnEl = createSpeedButton();
      overlay.appendChild(speedBtnEl);
    }
  }

  // --- UI: botão de pitch nativo no mini-player ---

  function updatePitchButtonVisual() {
    // o botão de pitch da pill foi removido — o controlo vive só no popover
    updatePitchToggleVisual();
  }

  function togglePitchLock() {
    pitchLocked = !pitchLocked;
    GM_setValue(PITCH_LOCK_KEY, pitchLocked);
    clearActivePreset();
    kickPitchPipeline();
    updatePitchButtonVisual();
  }


  // --- UI: botão + popover de velocidade ---

  // Raio (lightning) — ícone da velocidade, a laranja como no design
  const SPEED_ICON_SVG = `
    <svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path fill="currentColor" d="M9.5 1.3 3 9h4l-1 5.7L13 7H9l.5-5.7z"/>
    </svg>
  `;

  function nudgeRate(amount) {
    setRate(currentRate + amount);
  }

  function setRate(newRate) {
    currentRate = clampRate(newRate);
    GM_setValue(RATE_VALUE_KEY, currentRate);
    clearActivePreset();
    applyRateToAllAudio();
    updateSpeedDisplays();
  }

  function updateSpeedDisplays() {
    const label = `${currentRate.toFixed(2)}x`;
    if (speedBtnEl) {
      speedBtnEl.querySelector('.sc-fb-speed-btn-label').textContent = label;
      speedBtnEl.classList.toggle('active-rate', Math.abs(currentRate - RATE_DEFAULT) > 0.001);
    }
    // não sobrepor o texto enquanto o utilizador está a escrever um valor
    if (speedReadoutEl && !speedReadoutEl.classList.contains('editing')) {
      speedReadoutEl.textContent = label;
    }
    updateFaderPosition();
  }

  function closeSpeedPopover() {
    if (speedPopoverEl) { speedPopoverEl.remove(); speedPopoverEl = null; }
    speedReadoutEl = null;
  }

  // O popover abre centrado horizontalmente sobre o botão de velocidade
  // (a pill "1.35x" na barra do player) e por cima dele, já que a barra
  // do player fica presa ao fundo do ecrã; só cai para abrir por baixo
  // se genuinamente não houver espaço em cima.
  function positionSpeedPopover() {
    if (!speedPopoverEl || !speedBtnEl) return;
    const btnRect = speedBtnEl.getBoundingClientRect();
    const popRect = speedPopoverEl.getBoundingClientRect();

    let top = btnRect.top - popRect.height - 56;
    if (top < 8) top = btnRect.bottom + 10;

    let left = btnRect.left + (btnRect.width / 2) - (popRect.width / 2);
    const maxLeft = window.innerWidth - popRect.width - 8;
    left = Math.min(Math.max(8, left), Math.max(8, maxLeft));

    speedPopoverEl.style.top = `${top}px`;
    speedPopoverEl.style.left = `${left}px`;
  }

  function toggleSpeedPopover() {
    if (speedPopoverEl) { closeSpeedPopover(); return; }
    if (!speedBtnEl) return;

    speedPopoverEl = document.createElement('div');
    speedPopoverEl.id = 'sc-fb-speed-popover';
    speedPopoverEl.innerHTML = `
      <div class="sc-fb-pop-header">
        <div class="sc-fb-pop-title-group">
          <span class="sc-fb-pop-title-icon">${SPEED_ICON_SVG.trim()}</span>
        </div>
        <button type="button" id="sc-fb-reset-btn" title="Repor 1.00x">↺ Reset</button>
      </div>

      <div class="sc-fb-pop-body">
        <div class="sc-fb-pop-section">
          <div class="sc-fb-pop-label">Presets</div>
          <div class="sc-fb-presets-row">
            ${Object.values(PRESETS).map((p) => `<button type="button" class="sc-fb-preset-btn" data-preset="${p.key}" title="${p.label} — ${p.rate.toFixed(2)}x">${p.label}</button>`).join('')}
          </div>
        </div>

        <div class="sc-fb-pop-section">
          <div class="sc-fb-pop-label">Velocidade</div>
          <div class="sc-fb-fader-wrap">
            <div class="sc-fb-fader-track-col">
              <div class="sc-fb-fader-scale">
                <span>2.0x</span><span>1.5x</span><span>1.0x</span><span>0.5x</span>
              </div>
            </div>
            <div class="sc-fb-fader-info">
              <div class="sc-fb-speed-readout-wrap">
                <div class="sc-fb-speed-readout" id="sc-fb-speed-readout" title="Clica para escrever um valor exato" tabindex="0">${currentRate.toFixed(2)}x</div>
              </div>
              <div class="sc-fb-step-cluster">
                <button type="button" class="sc-fb-speed-step-btn" data-step="${-RATE_STEP_LARGE}" title="-0.10x">−2</button>
                <button type="button" class="sc-fb-speed-step-btn" data-step="${-RATE_STEP_SMALL}" title="-0.05x">−1</button>
                <button type="button" class="sc-fb-speed-step-btn" data-step="${RATE_STEP_SMALL}" title="+0.05x">+1</button>
                <button type="button" class="sc-fb-speed-step-btn" data-step="${RATE_STEP_LARGE}" title="+0.10x">+2</button>
              </div>
            </div>
          </div>
        </div>

        <div class="sc-fb-pop-section">
          <div class="sc-fb-pop-label">Pitch</div>
          <button type="button" id="sc-fb-pop-pitch-btn" class="sc-fb-pitch-toggle"></button>
        </div>
      </div>
    `;
    document.body.appendChild(speedPopoverEl);

    // o fader (rail + handle) é construído à parte porque precisa da altura
    // real do elemento já no DOM para calcular posições — innerHTML acima
    // não tem essa medida disponível ainda.
    buildFader();
    positionSpeedPopover();

    speedReadoutEl = speedPopoverEl.querySelector('#sc-fb-speed-readout');

    speedPopoverEl.querySelectorAll('.sc-fb-speed-step-btn').forEach((btn) => {
      btn.addEventListener('click', () => nudgeRate(parseFloat(btn.dataset.step)));
    });
    speedPopoverEl.querySelector('#sc-fb-reset-btn').addEventListener('click', () => {
      setRate(RATE_DEFAULT);
      activePresetKey = null;
      updatePresetButtons();
    });
    speedPopoverEl.querySelectorAll('.sc-fb-preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => applyPreset(btn.dataset.preset));
    });
    speedPopoverEl.querySelector('#sc-fb-pop-pitch-btn').addEventListener('click', () => togglePitchLock());

    // readout: clique para editar um valor exato (ex.: "1.37")
    speedReadoutEl.addEventListener('click', beginReadoutEdit);
    // atalhos de teclado: setas ajustam a velocidade enquanto o popover
    // está aberto (Shift = salto grande). Não interfere com o resto da
    // página porque só ouvimos DENTRO do próprio popover.
    speedPopoverEl.addEventListener('keydown', handleSpeedPopoverKeydown);

    updatePresetButtons();
    updatePitchToggleVisual();
  }

  // ---------- Fader vertical arrastável ----------
  // Construído via DOM (não template string) porque precisa de calcular a
  // altura real do carril para posicionar o cursor — mais simples e sem
  // reflow extra do que fazer isso a seguir a um innerHTML.
  function buildFader() {
    const col = speedPopoverEl.querySelector('.sc-fb-fader-track-col');
    if (!col) return;

    const rail = document.createElement('div');
    rail.className = 'sc-fb-fader-rail';
    const handle = document.createElement('div');
    handle.className = 'sc-fb-fader-handle';
    handle.id = 'sc-fb-fader-handle';
    handle.tabIndex = 0;
    col.appendChild(rail);
    col.appendChild(handle);

    updateFaderPosition();

    let dragging = false;
    let railRect = null;

    function rateFromClientY(clientY) {
      const usableTop = railRect.top + 8; // margem igual ao handle/2 aprox.
      const usableHeight = railRect.height - 16;
      const ratio = 1 - Math.min(1, Math.max(0, (clientY - usableTop) / usableHeight));
      const raw = RATE_MIN + ratio * (RATE_MAX - RATE_MIN);
      // "trava"/encaixa em saltos de 0.05x (como um fader com detentes),
      // em vez de seguir o rato de forma totalmente livre/contínua.
      return snapToStep(raw, RATE_STEP_SMALL);
    }

    function onPointerDown(ev) {
      dragging = true;
      railRect = rail.getBoundingClientRect();
      handle.classList.add('dragging');
      handle.setPointerCapture(ev.pointerId);
      ev.preventDefault();
    }
    function onPointerMove(ev) {
      if (!dragging) return;
      setRate(rateFromClientY(ev.clientY));
    }
    function onPointerUp(ev) {
      if (!dragging) return;
      dragging = false;
      handle.classList.remove('dragging');
      try { handle.releasePointerCapture(ev.pointerId); } catch (e) { /* ignora */ }
    }

    handle.addEventListener('pointerdown', onPointerDown);
    handle.addEventListener('pointermove', onPointerMove);
    handle.addEventListener('pointerup', onPointerUp);
    handle.addEventListener('pointercancel', onPointerUp);

    // clicar diretamente no carril (fora do handle) salta o fader para lá
    rail.addEventListener('click', (ev) => {
      railRect = rail.getBoundingClientRect();
      setRate(rateFromClientY(ev.clientY));
    });
  }

  // Posiciona o handle do fader de acordo com currentRate (0%..100% do
  // percurso, RATE_MIN em baixo, RATE_MAX em cima — como um fader real).
  function updateFaderPosition() {
    if (!speedPopoverEl) return;
    const handle = speedPopoverEl.querySelector('#sc-fb-fader-handle');
    const rail = speedPopoverEl.querySelector('.sc-fb-fader-rail');
    if (!handle || !rail) return;
    const ratio = (currentRate - RATE_MIN) / (RATE_MAX - RATE_MIN);
    const railHeight = rail.getBoundingClientRect().height || 108;
    const usable = railHeight - 16;
    const topPx = 8 + (1 - ratio) * usable;
    handle.style.top = `${topPx}px`;
    // pinta o "fill" abaixo do handle na rail (gradiente já definido no
    // CSS base; aqui só ajustamos onde a cor termina) + um leve glow no
    // topo do preenchimento, para combinar com o resto do acabamento.
    const fillPct = Math.round(ratio * 100);
    rail.style.background = `linear-gradient(180deg, #ff7a33 0%, #ff5500 ${Math.max(0, 100 - fillPct - 4)}%, #ff5500 ${100 - fillPct}%, #3a3a3e ${100 - fillPct}%, #322f30 100%)`;
  }

  // ---------- Editar valor exato por teclado ----------
  function beginReadoutEdit(ev) {
    if (speedReadoutEl.classList.contains('editing')) return;
    speedReadoutEl.classList.add('editing');
    speedReadoutEl.contentEditable = 'true';
    speedReadoutEl.textContent = currentRate.toFixed(2);
    // seleciona todo o texto para o utilizador poder escrever por cima direto
    const range = document.createRange();
    range.selectNodeContents(speedReadoutEl);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    speedReadoutEl.focus();

    function commit() {
      speedReadoutEl.classList.remove('editing');
      speedReadoutEl.contentEditable = 'false';
      const raw = parseFloat(speedReadoutEl.textContent.replace(',', '.'));
      if (!isNaN(raw)) setRate(raw);
      else updateSpeedDisplays(); // repõe o valor válido anterior
      speedReadoutEl.removeEventListener('blur', commit);
      speedReadoutEl.removeEventListener('keydown', onKey);
    }
    function onKey(e) {
      if (e.key === 'Enter') { e.preventDefault(); speedReadoutEl.blur(); }
      if (e.key === 'Escape') { e.preventDefault(); speedReadoutEl.textContent = currentRate.toFixed(2); speedReadoutEl.blur(); }
      e.stopPropagation(); // não deixar as setas do popover mexerem enquanto se escreve
    }
    speedReadoutEl.addEventListener('blur', commit);
    speedReadoutEl.addEventListener('keydown', onKey);
  }

  function handleSpeedPopoverKeydown(ev) {
    // não interferir enquanto se está a escrever um valor no readout
    if (document.activeElement === speedReadoutEl) return;
    if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      nudgeRate(ev.shiftKey ? RATE_STEP_LARGE : RATE_STEP_SMALL);
    } else if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      nudgeRate(ev.shiftKey ? -RATE_STEP_LARGE : -RATE_STEP_SMALL);
    }
  }

  // Marca visualmente o preset ativo no popover (se aberto).
  function updatePresetButtons() {
    if (!speedPopoverEl) return;
    speedPopoverEl.querySelectorAll('.sc-fb-preset-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.preset === activePresetKey);
    });
  }

  // Atualiza o toggle de pitch dentro do popover.
  function updatePitchToggleVisual() {
    if (!speedPopoverEl) return;
    const btn = speedPopoverEl.querySelector('#sc-fb-pop-pitch-btn');
    if (!btn) return;
    btn.classList.toggle('locked', pitchLocked);
    btn.innerHTML = pitchLocked
      ? '<span class="sc-fb-pitch-ic">🔒</span><span class="sc-fb-pitch-word">Pitch</span>'
      : '<span class="sc-fb-pitch-ic">🔓</span><span class="sc-fb-pitch-word">Pitch</span>';
    btn.title = pitchLocked
      ? 'Pitch trancado — mantém a altura ao mudar a velocidade (clica para libertar)'
      : 'Pitch livre — a altura sobe/desce com a velocidade, tipo nightcore/slowed (clica para trancar)';
  }

  let speedOutsideClickBound = false;

  function createSpeedButton() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'sc-fb-speed-btn';
    btn.className = 'sc-button sc-button-secondary sc-button-small sc-button-responsive sc-mr-1x';
    btn.innerHTML = `<span class="sc-fb-speed-icon">${SPEED_ICON_SVG.trim()}</span><span class="sc-fb-speed-btn-label sc-button-label">${currentRate.toFixed(2)}x</span>`;
    btn.title = 'Velocidade de reprodução';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleSpeedPopover();
    });
    speedBtnEl = btn;
    updateSpeedDisplays();

    // fecha o popover ao clicar fora dele — o listener só é ligado uma vez
    // (não a cada recriação do botão), para não acumular listeners caso o
    // botão tenha de ser recriado por a SC ter removido o anterior.
    //
    // IMPORTANTE: usamos a fase de CAPTURA (terceiro argumento `true`).
    // Handlers internos do popover (ex.: o chip de Pitch, que troca o seu
    // próprio innerHTML ao alternar estado) correm na fase de bubble —
    // se este listener também corresse em bubble, o nó clicado (e.target)
    // já podia ter sido desligado do DOM por esse innerHTML antes de
    // chegarmos aqui, fazendo `speedPopoverEl.contains(e.target)` devolver
    // false por engano e fechar o popover sozinho. Na fase de captura,
    // corremos ANTES de qualquer handler interno mexer no DOM.
    if (!speedOutsideClickBound) {
      speedOutsideClickBound = true;
      document.addEventListener('click', (e) => {
        if (!speedPopoverEl) return;
        if (speedPopoverEl.contains(e.target)) return;
        if (speedBtnEl && speedBtnEl.contains(e.target)) return;
        closeSpeedPopover();
      }, true);
    }

    return btn;
  }

  // ---------- Arranque ----------

  // O hook de áudio tem de estar montado o mais cedo possível — corre logo
  // à cabeça, fora do init(), independentemente do document.readyState,
  // porque @run-at document-start garante que este script corre ANTES do
  // bundle da própria SoundCloud, ou seja antes de qualquer <audio> ser
  // criado. Se isto corresse só dentro de init() (que espera por
  // DOMContentLoaded), a SC já teria tido tempo de criar e começar a tocar
  // o primeiro elemento de áudio sem o nosso patch montado.
  installAudioElementHook();

  function init() {
    injectStyles();
    refreshFbButtonVisibility();
    checkMutualsForCurrentPage();
    attachProfileHeaderBannerButton();
    watchUrlChanges();
    watchForNewTracks();
    watchAudioForRateChanges();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();