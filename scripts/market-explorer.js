/* Full-universe in-memory Market Explorer engine (`EXPLORER_UNIVERSE_V1`, Item 8).
 * Decodes the compact columnar payload (~2,632+ rows) and executes search, multi-filter,
 * sorting, pagination, and CSV export purely in memory without DOM tr scanning.
 */
(function (root) {
  'use strict';

  const BIT_ORDINARY_EQ = 1 << 0;
  const BIT_PRICE_10 = 1 << 1;
  const BIT_PRICE_50 = 1 << 2;
  const BIT_ADV20_1CR = 1 << 3;
  const BIT_ADV20_5CR = 1 << 4;
  const BIT_ADV50_1CR = 1 << 5;
  const BIT_MIN_50_SESS = 1 << 6;
  const BIT_FULL_252 = 1 << 7;
  const BIT_NO_SURVEILLANCE = 1 << 8;
  const BIT_HIGH_DELIVERY = 1 << 9;

  const SETUP_BREAKOUT = 1 << 0;
  const SETUP_COILED = 1 << 1;
  const SETUP_POCKET_PIVOT = 1 << 2;
  const SETUP_STAGE2 = 1 << 3;
  const SETUP_VCP_HEURISTIC = 1 << 4;

  function decodeExplorerPayload(doc) {
    if (!doc || doc.contract !== 'EXPLORER_UNIVERSE_V1' || !Array.isArray(doc.columns) || !Array.isArray(doc.rows)) {
      throw new Error('Invalid EXPLORER_UNIVERSE_V1 payload');
    }
    const cols = doc.columns;
    if (new Set(cols).size !== cols.length || !cols.includes('symbol') || !cols.includes('close') ||
        (doc.canonical_count != null && doc.canonical_count !== doc.rows.length)) {
      throw new Error('Explorer population does not reconcile');
    }
    const records = new Array(doc.rows.length);
    const symbols = new Set();
    for (let i = 0; i < doc.rows.length; i += 1) {
      const tuple = doc.rows[i];
      if (!Array.isArray(tuple) || tuple.length !== cols.length) throw new Error('Invalid Explorer row');
      const obj = Object.create(null);
      for (let c = 0; c < cols.length; c += 1) {
        obj[cols[c]] = c < tuple.length ? tuple[c] : null;
      }
      if (!/^[A-Z0-9&_.-]+$/.test(obj.symbol) || symbols.has(obj.symbol)) throw new Error('Invalid Explorer symbol');
      symbols.add(obj.symbol);
      obj._search = `${obj.symbol || ''} ${obj.name || ''} ${obj.sector || ''}`.toLowerCase();
      records[i] = obj;
    }
    return {
      meta: {
        contract: doc.contract,
        as_of: doc.as_of,
        gold_run_id: doc.gold_run_id,
        valuation_release_id: doc.valuation_release_id || null,
        canonical_count: doc.canonical_count ?? records.length,
        blocked_count: doc.blocked_count ?? 0,
      },
      records,
    };
  }

  function filterRecords(records, opts = {}) {
    const q = String(opts.query || '').trim().toLowerCase();
    const sector = opts.sector && opts.sector !== 'ALL' ? String(opts.sector) : null;
    const requiredInstBits = Number(opts.institutionalMask || 0);
    const requiredSetupBits = Number(opts.setupMask || 0);
    const minRs = Number.isFinite(opts.minRs) ? opts.minRs : null;
    const minAdv20Cr = Number.isFinite(opts.minAdv20Cr) ? opts.minAdv20Cr : null;
    const maxOffsetPct = Number.isFinite(opts.maxOffsetFromHighPct) ? opts.maxOffsetFromHighPct : null;
    const minPe = Number.isFinite(opts.minPe) ? opts.minPe : null;
    const maxPe = Number.isFinite(opts.maxPe) ? opts.maxPe : null;
    const minTrend = Number.isFinite(opts.minTrendScore) ? opts.minTrendScore : null;
    const predicate = typeof opts.predicate === 'function' ? opts.predicate : null;

    const out = [];
    for (let i = 0; i < records.length; i += 1) {
      const r = records[i];
      if (q && !r._search.includes(q)) continue;
      if (sector && r.sector !== sector) continue;
      if (requiredInstBits && (((r.institutional_mask || 0) & requiredInstBits) !== requiredInstBits)) continue;
      if (requiredSetupBits && (((r.setup_mask || 0) & requiredSetupBits) !== requiredSetupBits)) continue;
      if (minRs !== null && !(Number.isFinite(r.rs_pct) && r.rs_pct >= minRs)) continue;
      if (minAdv20Cr !== null && !(Number.isFinite(r.adv20_cr) && r.adv20_cr >= minAdv20Cr)) continue;
      if (maxOffsetPct !== null && !(Number.isFinite(r.offset_from_high_pct) && r.offset_from_high_pct >= -Math.abs(maxOffsetPct))) continue;
      if (minPe !== null && !(Number.isFinite(r.pe) && r.pe >= minPe)) continue;
      if (maxPe !== null && !(Number.isFinite(r.pe) && r.pe > 0 && r.pe <= maxPe)) continue;
      if (minTrend !== null && !(Number.isFinite(r.trend_score) && r.trend_score >= minTrend)) continue;
      if (predicate && !predicate(r)) continue;
      out.push(r);
    }
    return out;
  }

  function sortRecords(records, key, direction = 'desc') {
    const dir = direction === 'asc' ? 1 : -1;
    const copy = records.slice();
    copy.sort((a, b) => {
      const va = a[key];
      const vb = b[key];
      const na = va === null || va === undefined || (typeof va === 'number' && !Number.isFinite(va));
      const nb = vb === null || vb === undefined || (typeof vb === 'number' && !Number.isFinite(vb));
      if (na && nb) return String(a.symbol || '').localeCompare(String(b.symbol || ''));
      if (na) return 1;  // Always place missing values last regardless of direction
      if (nb) return -1;
      if (typeof va === 'number' && typeof vb === 'number') {
        if (va !== vb) return (va - vb) * dir;
      } else {
        const cmp = String(va).localeCompare(String(vb));
        if (cmp !== 0) return cmp * dir;
      }
      return String(a.symbol || '').localeCompare(String(b.symbol || ''));
    });
    return copy;
  }

  function paginateRecords(records, page = 1, pageSize = 24) {
    const safeSize = Math.max(1, Math.min(200, Number(pageSize) || 24));
    const total = records.length;
    const totalPages = Math.max(1, Math.ceil(total / safeSize));
    const safePage = Math.max(1, Math.min(totalPages, Number(page) || 1));
    const start = (safePage - 1) * safeSize;
    return {
      page: safePage,
      pageSize: safeSize,
      total,
      totalPages,
      startIndex: start,
      rows: records.slice(start, start + safeSize),
    };
  }

  function toCsv(records, columns) {
    const cols = columns || [
      'symbol', 'name', 'sector', 'series', 'close', 'change_pct',
      'offset_from_high_pct', 'adv20_cr', 'rs_pct', 'deliv_pct_20d',
      'pe', 'pb', 'roe', 'mcap_cr', 'surveillance_label', 'analytics_status',
    ];
    const esc = (v) => {
      if (v === null || v === undefined) return '';
      const s = typeof v === 'string' && /^[\s]*[=+@-]/.test(v) ? "'" + v : String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [cols.join(',')];
    for (let i = 0; i < records.length; i += 1) {
      lines.push(cols.map((c) => esc(records[i][c])).join(','));
    }
    return lines.join('\n');
  }

  async function loadExplorerUniverse(url = '/stocks/explorer_universe_v1.json', sha256) {
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`Explorer universe unavailable (HTTP ${res.status})`);
    if (sha256) {
      const raw = await res.arrayBuffer();
      const actual = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', raw)),
        byte => byte.toString(16).padStart(2, '0')).join('');
      if (actual !== sha256) throw new Error('Explorer release changed. Reload this page.');
      return decodeExplorerPayload(JSON.parse(new TextDecoder().decode(raw)));
    }
    const doc = await res.json();
    return decodeExplorerPayload(doc);
  }

  function mountAdminResearch(panel, snapshot, hash) {
    const endpoint = 'https://firestore.googleapis.com/v1/projects/gen-lang-client-0351310802/databases/(default)/documents/';
    const box = document.createElement('details');
    box.hidden = true;
    box.className = 'sb-private-research';
    box.style.cssText = 'margin:16px 0;padding:16px;border:1px solid #719c86;border-radius:14px;background:rgba(70,140,102,.06);color:inherit';
    box.innerHTML = '<summary style="cursor:pointer;font-weight:700">Admin Research · Institutional filters</summary><div role="status" style="margin:12px 0"></div><div data-private-body></div>';
    const message = box.querySelector('[role=status]');
    const body = box.querySelector('[data-private-body]');
    const heading = panel.querySelector('h2');
    if (heading) heading.after(box); else panel.prepend(box);
    let version = 0, timer, controller, auth;
    function clear() {
      version++; controller?.abort(); clearTimeout(timer);
      box.open = false; box.hidden = true; message.textContent = ''; body.replaceChildren();
    }
    async function read(path, user, signal) {
      const token = await user.getIdToken();
      const response = await fetch(endpoint + path, {headers:{Authorization:'Bearer '+token},
        cache:'no-store', credentials:'omit', redirect:'error', signal});
      if (!response.ok) throw new Error(String(response.status));
      return (await response.json()).fields;
    }
    function render(data) {
      const stocks = new Map(snapshot.records.map(r=>[r.symbol,r]));
      if (data.session !== snapshot.meta.as_of || data.gold !== snapshot.meta.gold_run_id ||
          data.explorer !== hash || data.rows.length !== stocks.size ||
          new Set(data.rows.map(row=>row[0])).size !== stocks.size ||
          data.rows.some(row=>row.length!==9 || !stocks.has(row[0]))) throw Error('release');
      const labels = ['Min. 20-day turnover (₹ Cr)','Min. FPI change (pp)','Min. DII change (pp)',
        'Max. promoter pledge (%)','Min. delivery (%)','Min. excess vs Nifty 500 (pp)','Surveillance','Basic industry'];
      const make = (parent, tag, text='') => {
        const el=document.createElement(tag); el.textContent=text; parent.append(el); return el;
      };
      const grid=make(body,'div');
      grid.style.cssText='display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,205px),1fr));gap:14px';
      const available = (value,i) => i<6 ? Number.isFinite(value) : i===6 ? ['CLEAR','FLAGGED'].includes(value) : !!value;
      const inputs=labels.map((label,i)=>{
        const values=data.rows.map(r=>r[i+1]).filter(v=>available(v,i));
        const wrap=make(grid,'label',label);
        wrap.style.cssText='display:flex;flex-direction:column;gap:6px;font-size:14px;font-weight:600';
        const field=make(wrap,i<6?'input':'select');
        if(i<6){field.type='number';field.step='any';field.placeholder='Any value';}
        else {field.add(new Option('Any',''));for(const v of [...new Set(values)].sort()) field.add(new Option(v,v));}
        field.disabled=!values.length;
        field.style.cssText='padding:10px;min-height:44px;border-radius:8px;border:1px solid #81968c;min-width:0';
        make(wrap,'small',values.length ? values.length.toLocaleString('en-IN')+' covered' : 'No verified data');
        return field;
      });
      const tools=make(body,'div');
      tools.style.cssText='display:flex;gap:10px;flex-wrap:wrap;margin:16px 0;align-items:center';
      const search=make(tools,'input');search.type='search';search.placeholder='Company or symbol';
      search.setAttribute('aria-label','Search admin research');search.style.cssText='padding:10px;max-width:100%;border-radius:8px';
      const button=(label,action)=>{const b=make(tools,'button',label);b.type='button';b.onclick=action;
        b.style.cssText='padding:10px 14px;border-radius:9px;background:#225740;color:white;border:0;cursor:pointer';return b;};
      let offset=0;
      button('Clear',()=>{search.value='';for(const f of inputs) f.value='';update();});
      const prev=button('Previous',()=>{offset-=25;draw();});
      const next=button('Next',()=>{offset+=25;draw();});
      const scroll=make(body,'div');scroll.style.overflowX='auto';
      const table=make(scroll,'table');table.style.width='100%';
      const head=make(make(table,'thead'),'tr');
      const metrics=['Turnover ₹ Cr','FPI Δ pp','DII Δ pp','Pledged %','Delivery %','Excess pp','Surveillance','Industry'];
      const visible=metrics.map((_,i)=>i).filter(i=>!inputs[i].disabled);
      for(const label of ['Company','Symbol','Close ₹',...visible.map(i=>metrics[i])]) make(head,'th',label);
      const rows=make(table,'tbody');
      function update(){offset=0;draw();}
      function draw(){
        const q=search.value.trim().toUpperCase();
        const filtered=data.rows.filter(r=>{
          const s=stocks.get(r[0]);
          return (s.symbol+' '+s.name).toUpperCase().includes(q) &&
            inputs.every((f,i)=>!f.value || (available(r[i+1],i) &&
              (i>=6 ? r[i+1]===f.value : i===3 ? r[i+1]<=Number(f.value) : r[i+1]>=Number(f.value))));
        }).sort((a,b)=>(b[1]??-1)-(a[1]??-1));
        prev.disabled=offset===0;next.disabled=offset+25>=filtered.length;
        message.textContent='Private · '+data.session+' · '+filtered.length+' matches · '+visible.length+
          ' of 8 filters available. Missing values are excluded when filtered. Export disabled.';
        rows.replaceChildren();
        for(const r of filtered.slice(offset,offset+25)){
          const tr=make(rows,'tr'),s=stocks.get(r[0]);
          for(const value of [s.name,s.symbol,s.close,...visible.map(i=>r[i+1])]){
            const td=make(tr,'td',typeof value==='number'?value.toLocaleString('en-IN',{maximumFractionDigits:3}):value??'—');
            td.style.padding='10px';
          }
        }
        if(!filtered.length) make(make(rows,'tr'),'td','No companies match. Clear a filter to broaden your search.').colSpan=3+visible.length;
      }
      grid.oninput=search.oninput=update;draw();
    }
    async function identify(user) {
      clear();
      if(!user || !user.emailVerified) return;
      controller=new AbortController();
      const id=version;
      try {
        const role=await read('research_admins_v1/'+encodeURIComponent(user.uid),user,controller.signal);
        if(id===version && auth.currentUser===user && role.enabled.booleanValue===true) box.hidden=false;
      } catch { /* Normal accounts have no admin surface. */ }
    }
    box.ontoggle=async()=>{
      if(box.hidden) return;
      if(!box.open){version++;controller?.abort();clearTimeout(timer);body.replaceChildren();message.textContent='';return;}
      const user=auth.currentUser,id=++version;
      controller=new AbortController();
      message.textContent='Checking private coverage…';
      try{
        const doc=await read('research_private_v1/explorer',user,controller.signal);
        if(id!==version || auth.currentUser!==user || !box.open) return;
        const remaining=Date.parse(doc.expiresAt.timestampValue)-Date.now();
        if(!(remaining>0)) throw Error('expired');
        render(JSON.parse(doc.payload.stringValue));
        timer=setTimeout(()=>identify(auth.currentUser),Math.min(remaining,300000));
      }catch(e){
        if(id!==version) return;
        if(e.message==='403'||e.message==='401') return clear();
        body.replaceChildren();message.textContent='Private data is unavailable for this release. Close and reopen to retry.';
      }
    };
    window.addEventListener('pagehide',clear);
    window.addEventListener('pageshow',e=>{if(e.persisted && auth) identify(auth.currentUser);});
    function connect(){
      if(!window.firebase?.apps?.length || !window.firebase.auth) return;
      if(!auth){auth=window.firebase.auth();auth.onIdTokenChanged(identify);}
    }
    connect();window.addEventListener('focus',connect);
    if(!auth){const poll=setInterval(()=>{connect();if(auth)clearInterval(poll);},1500);setTimeout(()=>clearInterval(poll),60000);}
  }

  function mountExplorer(sha256) {
    const previous = document.getElementById('tabBtnScreener');
    const technical = document.getElementById('tab-screener');
    if (!previous || !technical || document.getElementById('tab-full-explorer')) return;
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'tab-btn';
    tab.dataset.proGroup = 'market';
    tab.textContent = 'Market Explorer';
    for (const child of previous.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) child.textContent = child.textContent.replace('Market Explorer', 'Technical screen');
    }
    previous.after(tab);
    const panel = document.createElement('section');
    panel.id = 'tab-full-explorer';
    panel.className = 'tab-content';
    panel.setAttribute('aria-label', 'Full market explorer');
    panel.innerHTML = `
      <div class="table-container">
        <h2>Market Explorer</h2>
        <p role="status" data-status></p>
        <div class="filter-row-top">
          <label>Company <input type="search" data-query placeholder="Name, symbol, or sector"></label>
          <label>Sector <select data-sector><option value="">All sectors</option></select></label>
          <label>Min. average traded value <input type="number" min="0" step="0.1" data-adv placeholder="₹ crore, 20 sessions"></label>
          <label>Max. P/E <input type="number" min="0" step="1" data-pe></label>
          <button type="button" data-csv disabled>Export CSV</button>
        </div>
        <div style="overflow:auto">
          <table><thead><tr><th>Company</th><th>Sector</th><th>EOD price</th><th>Quote date</th>
          <th>Avg. value (₹ Cr)</th><th>RS percentile</th><th>P/E</th></tr></thead><tbody></tbody></table>
        </div>
        <nav aria-label="Explorer pages"><button type="button" data-prev>Previous</button>
        <button type="button" data-next>Next</button></nav>
        <div data-studio></div>
      </div>`;
    technical.after(panel);
    const field = name => panel.querySelector(`[data-${name}]`);
    let data, loading, page = 1, matches = [], predicate;
    const format = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 });
    const numeric = name => field(name).value === '' ? null : field(name).valueAsNumber;
    function draw() {
      if (!data) return;
      matches = filterRecords(data.records, { query: field('query').value, sector: field('sector').value,
        minAdv20Cr: numeric('adv'), maxPe: numeric('pe'), predicate });
      const result = paginateRecords(matches, page);
      page = result.page;
      field('status').textContent = matches.length
        ? `${result.startIndex + 1}–${result.startIndex + result.rows.length} of ${matches.length} matching · ${data.meta.canonical_count} equities · ${data.meta.as_of}`
        : `No companies match these filters · ${data.meta.canonical_count} equities · ${data.meta.as_of}`;
      const body = panel.querySelector('tbody');
      body.replaceChildren();
      for (const row of result.rows) {
        const tr = body.insertRow();
        const link = document.createElement('a');
        link.href = '/?mode=pro#stock/' + encodeURIComponent(row.symbol);
        link.textContent = `${row.name} (${row.symbol})`;
        tr.insertCell().appendChild(link);
        for (const [key, value] of Object.entries({ sector: row.sector, close: row.close,
          price_as_of: row.price_as_of, adv20_cr: row.adv20_cr, rs_pct: row.rs_pct, pe: row.pe })) {
          const cell = tr.insertCell();
          cell.textContent = value == null ? '—' : typeof value === 'number' ? format.format(value) : value;
          if (key === 'adv20_cr' && row.adv_value_basis === 'EST_CLOSE_X_VOL') {
            cell.textContent = '≈' + cell.textContent;
            cell.title = 'Estimated using closing price × volume';
          }
        }
      }
      field('prev').disabled = page === 1;
      field('next').disabled = page === result.totalPages;
      field('csv').disabled = !matches.length;
    }
    tab.addEventListener('click', async () => {
      window.switchTab(panel.id, tab);
      if (data || loading) return;
      field('status').textContent = 'Loading the published market snapshot…';
      loading = true;
      try {
        data = await loadExplorerUniverse(undefined, sha256);
        mountAdminResearch(panel, data, sha256);
        const sectors = [...new Set(data.records.map(row => row.sector).filter(Boolean))].sort();
        sectors.forEach(sector => field('sector').add(new Option(sector, sector)));
        if (window.StockerboardStudio && window.StockerboardQueryEngine) {
          window.StockerboardStudio.mountPilot(field('studio'), data.records, (nextPredicate, restore) => {
            predicate = nextPredicate;
            if (restore) for (const name of ['query', 'sector', 'adv', 'pe']) field(name).value = '';
            page = 1;
            draw();
          });
        }
        draw();
      } catch (error) {
        field('status').textContent = error.message;
      } finally {
        loading = false;
      }
    });
    for (const name of ['query', 'sector', 'adv', 'pe']) {
      field(name).addEventListener('input', () => { page = 1; draw(); });
    }
    field('prev').addEventListener('click', () => { page -= 1; draw(); });
    field('next').addEventListener('click', () => { page += 1; draw(); });
    field('csv').addEventListener('click', () => {
      const fields = ['symbol', 'name', 'sector', 'close', 'price_as_of', 'adv20_cr', 'adv_value_basis', 'rs_pct', 'pe'];
      const url = URL.createObjectURL(new Blob([toCsv(matches, fields)], { type: 'text/csv;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `stockerboard-explorer-${data.meta.as_of}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }

  const api = {
    BIT_ORDINARY_EQ,
    BIT_PRICE_10,
    BIT_PRICE_50,
    BIT_ADV20_1CR,
    BIT_ADV20_5CR,
    BIT_ADV50_1CR,
    BIT_MIN_50_SESS,
    BIT_FULL_252,
    BIT_NO_SURVEILLANCE,
    BIT_HIGH_DELIVERY,
    SETUP_BREAKOUT,
    SETUP_COILED,
    SETUP_POCKET_PIVOT,
    SETUP_STAGE2,
    SETUP_VCP_HEURISTIC,
    decodeExplorerPayload,
    filterRecords,
    sortRecords,
    paginateRecords,
    toCsv,
    loadExplorerUniverse,
  };

  root.StockerboardExplorer = api;
  if (typeof document !== 'undefined' && document.currentScript?.dataset.researchSha256) {
    mountExplorer(document.currentScript.dataset.researchSha256);
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
