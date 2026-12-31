(function(root){
 'use strict';
 const requests=new Map();
 const statementCache=new Map();
 const inflightStatements=new Map();
 const historyCache=new Map();
 const historyInflight=new Map();
 const HISTORY_CACHE_MAX=40;
 let currentStatementRelease=null;
 const valid=s=>typeof s==='string'&&/^[A-Z0-9&_.-]{1,40}$/.test(s);
 const sha=async raw=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',raw))].map(v=>v.toString(16).padStart(2,'0')).join('');
 function lruGet(map,key){if(!map.has(key))return undefined;const val=map.get(key);map.delete(key);map.set(key,val);return val;}
 function lruSet(map,key,val,max){if(map.has(key))map.delete(key);map.set(key,val);while(map.size>max){const oldest=map.keys().next().value;map.delete(oldest);}}
 function encodeAssetPath(relPath){return String(relPath||'').split('/').map(seg=>encodeURIComponent(seg)).join('/');}
 function abortError(){const e=Error('Request aborted');e.name='AbortError';return e;}
 function withAbortSignal(promise,signal){
  if(!signal)return promise;
  if(signal.aborted)return Promise.reject(abortError());
  return new Promise((resolve,reject)=>{
   const onAbort=()=>{signal.removeEventListener('abort',onAbort);reject(abortError());};
   signal.addEventListener('abort',onAbort,{once:true});
   promise.then(v=>{signal.removeEventListener('abort',onAbort);resolve(v);},err=>{signal.removeEventListener('abort',onAbort);reject(err);});
  });
 }
 function clearCache(){
  requests.clear();
  statementCache.clear();
  inflightStatements.clear();
  historyCache.clear();
  historyInflight.clear();
  currentStatementRelease=null;
 }
 function isRangeCompatible(range,price,sessionDate){
  if(!range||!price)return false;
  const lo=Number(range.low_52w),hi=Number(range.high_52w),close=Number(price.close);
  if(!Number.isFinite(lo)||!Number.isFinite(hi)||lo<=0||hi<lo||!Number.isFinite(close))return false;
  if(close<lo||close>hi)return false;
  if(range.price_as_of&&price.as_of&&range.price_as_of!==price.as_of)return false;
  if(sessionDate&&price.as_of&&price.as_of!==sessionDate&&range.price_as_of!==price.as_of)return false;
  return true;
 }
 function normalizeSha256(val){
  if(typeof val!=='string')return '';
  const cleaned=val.trim().toLowerCase();
  return /^[a-f0-9]{64}$/.test(cleaned)?cleaned:'';
 }
 function safeHttpsUrl(rawUrl){
  if(typeof rawUrl!=='string'||!rawUrl.trim())return null;
  try{const parsed=new URL(rawUrl.trim());return parsed.protocol==='https:'&&!parsed.username&&!parsed.password?parsed.href:null;}catch(_){return null;}
 }
 function groupFilings(doc){
  const st=doc?.statements||{};
  const sectionSpecs=[
   ['annual_pnl','annual_pnl','Annual results'],
   ['quarterly','quarterly','Quarterly results'],
   ['balance_sheet','balance_sheet','Balance sheet'],
   ['cash_flow','cash_flow','Cash flow']
  ];
  const groupsMap=new Map();
  const auditRank={AUDITED:3,LIMITED_REVIEW:2,UNAUDITED:1,NOT_ASSERTED:0};
  for(const [key,sectionName,typeLabel] of sectionSpecs){
   const list=Array.isArray(st[key])?st[key]:[];
   for(const period of list){
    const shaHex=normalizeSha256(period?.artifact_sha256);
    const filingId=typeof period?.filing_id==='string'?period.filing_id.trim():'';
    if(!shaHex&&!filingId)continue;
    const sourceTag=String(period.source||period.exchange||'').trim().toUpperCase();
    const groupKey=shaHex?`sha256:${shaHex}`:sourceTag?
     `filing:${sourceTag}:${filingId}`:`unscoped:${key}:${groupsMap.size}`;
    const keyType=shaHex?'artifact_sha256':sourceTag?'scoped_filing_id':'unscoped_reference';
    let group=groupsMap.get(groupKey);
    if(!group){
     group={key:groupKey,keyType,artifactSha256:shaHex||null,filingIds:[],sources:[],sourceUrls:[],scopes:[],
      auditStatus:period.audit_status||'NOT_ASSERTED',latestPeriodEnd:period.period_end||'',
      latestKnownAt:period.known_at||period.published_at||'',primarySection:sectionName,
      primaryScope:period.scope||doc?.default_scope||'CONSOLIDATED',rawOccurrenceCount:0,
      periodsCovered:[],_seenPeriodSlots:new Set()};
     groupsMap.set(groupKey,group);
    }
    group.rawOccurrenceCount+=1;
    const slotKey=JSON.stringify([sectionName,period.scope,period.period_start,period.period_end,
     period.duration_kind,period.basis,period.revision_number]);
    if(!group._seenPeriodSlots.has(slotKey)){
     group._seenPeriodSlots.add(slotKey);
     group.periodsCovered.push({section:sectionName,typeLabel,period_end:period.period_end||'',
      period_start:period.period_start||null,scope:period.scope||'—',basis:period.basis||'REPORTED',
      duration_kind:period.duration_kind||null,audit_status:period.audit_status||'NOT_ASSERTED',
      revision_number:period.revision_number??null});
    }
    if(filingId&&!group.filingIds.includes(filingId))group.filingIds.push(filingId);
    if(sourceTag&&!group.sources.includes(sourceTag))group.sources.push(sourceTag);
    const verifiedUrl=safeHttpsUrl(period.source_url);
    if(verifiedUrl&&!group.sourceUrls.includes(verifiedUrl))group.sourceUrls.push(verifiedUrl);
    if(period.scope&&!group.scopes.includes(period.scope))group.scopes.push(period.scope);
    const candAudit=period.audit_status||'NOT_ASSERTED';
    if((auditRank[candAudit]||0)>(auditRank[group.auditStatus]||0))group.auditStatus=candAudit;
    if((period.period_end||'')>group.latestPeriodEnd){
     group.latestPeriodEnd=period.period_end||'';
     group.primarySection=sectionName;
     if(period.scope)group.primaryScope=period.scope;
    }
    const knownAt=period.known_at||period.published_at||'';
    if(knownAt>group.latestKnownAt)group.latestKnownAt=knownAt;
   }
  }
  const groups=[...groupsMap.values()].map(g=>{
   g.periodsCovered.sort((a,b)=>(b.period_end||'').localeCompare(a.period_end||'')||a.section.localeCompare(b.section));
   g.scopes.sort();
   g.duplicateMirrorCount=Math.max(0,g.rawOccurrenceCount-g.periodsCovered.length);
   g.distinctPeriods=[...new Set(g.periodsCovered.map(p=>p.period_end).filter(Boolean))];
   delete g._seenPeriodSlots;
   return g;
  });
  const slotHashes=new Map();
  for(const g of groups){
   for(const p of g.periodsCovered){
    const slot=JSON.stringify([p.section,p.scope,p.period_start,p.period_end,p.duration_kind,p.basis]);
    if(!slotHashes.has(slot))slotHashes.set(slot,new Set());
    slotHashes.get(slot).add(g.key);
   }
  }
  for(const g of groups){
   g.isAmendmentCandidate=g.periodsCovered.some(p=>(slotHashes.get(
    JSON.stringify([p.section,p.scope,p.period_start,p.period_end,p.duration_kind,p.basis]))?.size||0)>1);
  }
  groups.sort((a,b)=>(b.latestKnownAt||b.latestPeriodEnd||'').localeCompare(a.latestKnownAt||a.latestPeriodEnd||'')||
   (b.latestPeriodEnd||'').localeCompare(a.latestPeriodEnd||'')||a.key.localeCompare(b.key));
  return groups;
 }
 const messages={MISSING_CERTIFIED_INPUT:'The required inputs have not been verified yet.',
  UNSUPPORTED_INPUT_CONTRACT:'This measure is awaiting verified calculation inputs.',
  UNSUPPORTED_DOMAIN_SEMANTICS:'A verified calculation for this type of business is not available yet.',
  DOMAIN_NOT_APPLICABLE:'This measure does not apply to this type of business.',
  NOT_APPLICABLE_SECTOR_POLICY:'This measure does not apply to this type of business.',
  NO_CURRENT_SESSION_QUOTE:'No quote is available for the current market session.',
  MISSING_CERTIFIED_CURRENT_SHARE_STATE:'A verified current share count is required.',
  MISSING_RESOLVED_FINANCIAL_IDENTITY:'Verified company financial statements are not available yet.',
  MISSING_MATCHED_SCOPE_FINANCIAL_INPUT:'Verified financial inputs for this reporting scope are unavailable.',
  DIVIDEND_WINDOW_COMPLETENESS_UNVERIFIED:'The complete dividend history has not been verified yet.',
  NEGATIVE_OR_ZERO_DENOMINATOR:'The denominator is nonpositive for this measure.',
  REVALIDATION_REQUIRED:'This measure is undergoing policy revalidation.',
  REPORTING_SCHEDULE_UNVERIFIED:'Company reporting schedule has not been verified.',
  UNRESOLVED_CURRENT_IDENTITY:'Security identity is awaiting exchange reconciliation.',
  NO_VERIFIED_USABLE_VALUES:'Verified financial statements are not available in this release.'};
 const reasonText=cell=>messages[cell?.reason]||(cell?.status==='NOT_APPLICABLE'?'This measure is not applicable.':'A verified value is not available in this release.');
 function initialFinancialView(doc){
  const scope=doc.default_scope||'CONSOLIDATED',has=key=>(doc.statements?.[key]||[]).some(p=>p.scope===scope&&Object.values(p.metrics||{}).some(c=>c.status==='AVAILABLE'));
  let period=has('annual_pnl')?'annual':has('quarterly')?'quarterly':has('ttm')?'ttm':'annual';
  const statement=['annual_pnl','quarterly','ttm'].some(has)?'income':has('balance_sheet')?'balance':has('cash_flow')?'cashflow':has('ratios')?'ratios':'income';
  if(statement==='cashflow'&&!(doc.statements.cash_flow||[]).some(p=>p.scope===scope&&p.duration_kind==='ANNUAL'))period='quarterly';
  return {scope,period,statement};
 }
 function notice(id,text){
  if(typeof document==='undefined')return;
  let n=document.getElementById(id);if(!n){n=document.createElement('p');n.id=id;n.setAttribute('role','status');n.style.cssText='padding:12px 16px;border:1px solid #ddebe2;border-radius:10px;background:#eff7f2;color:#315747;font-size:14px;line-height:1.6';(document.querySelector('main')||document.body).prepend(n);}n.textContent=text;
 }
 function annotateMetrics(d){
  if(typeof document==='undefined')return;
  for(const [key,id] of Object.entries({market_cap:'kpiMcap',pe:'kpiPe',roe:'kpiRoe',revenue:'kpiRev',net_margin_pct:'kpiMargin',bvps:'kpiDiv'})){
   const node=document.getElementById(id),cell=d.metric_availability?.[key];if(!node||!cell)continue;
   const text=cell.status==='AVAILABLE'?(cell.price_as_of?'Price basis: '+cell.price_as_of:'Verified value'):reasonText(cell);
   node.title=text;if(cell.status!=='AVAILABLE'&&node.nextElementSibling)node.nextElementSibling.textContent=text;
  }
 }
 async function marketSnapshot(){
  if(!requests.has('market'))requests.set('market',fetch('/stocks/market_universe_index_v1.json',{cache:'no-cache'}).then(async r=>{
   if(!r.ok)throw Error('Market universe unavailable');
   const raw=await r.arrayBuffer(),data=JSON.parse(new TextDecoder().decode(raw));
   if(!Array.isArray(data.stocks)||data.count!==data.stocks.length||new Set(data.stocks.map(row=>row[0])).size!==data.count)throw Error('Invalid market population');
   return {data,digest:await sha(raw)};
  }).catch(e=>{requests.delete('market');throw e;}));
  return requests.get('market');
 }
 async function marketIndex(){return (await marketSnapshot()).data;}
 async function institutionalOwnership(symbol){
  const market=await marketIndex();
  const release=await (await fetch('/pro-snapshot.manifest.json',{cache:'no-cache'})).json();
  if(release.market_session!==market.as_of||!/^[a-f0-9]{64}$/.test(release.explorer_sha256||''))return null;
  const key='explorer:'+release.explorer_sha256;
  if(!requests.has(key)){
   requests.set(key,(async()=>{
    const response=await fetch('/stocks/explorer_universe_v1.json',{cache:'no-cache'});
    if(!response.ok)throw new Error('Ownership evidence could not load');
    const raw=await response.arrayBuffer();
    if(await sha(raw)!==release.explorer_sha256)throw new Error('Ownership evidence is from a different release');
    const payload=JSON.parse(new TextDecoder().decode(raw));
    if(payload.contract!=='EXPLORER_UNIVERSE_V1'||payload.as_of!==market.as_of
       ||payload.gold_run_id!==release.gold_run_id||!Array.isArray(payload.columns)||!Array.isArray(payload.rows)){
     throw new Error('Ownership evidence does not match the current market');
    }
    return payload;
   })().catch(error=>{requests.delete(key);throw error;}));
  }
  const payload=await requests.get(key);
  const symbolIndex=payload.columns.indexOf('symbol');
  const row=payload.rows.find(item=>item[symbolIndex]===symbol);
  return row?.length===payload.columns.length ? Object.fromEntries(payload.columns.map((field,index)=>[field,row[index]])) : null;
 }
 async function index({refresh=false}={}){
  if(refresh)requests.delete('index');
  if(!requests.has('index'))requests.set('index',fetch('/financial-statements/index.json',{cache:'no-cache'}).then(async r=>{if(!r.ok)throw Error('Statement index unavailable');const d=await r.json();if(d.schema_version!=='1.0')throw Error('Unsupported statement release');if(currentStatementRelease&&currentStatementRelease!==d.release_id){statementCache.clear();inflightStatements.clear();requests.delete('valuations');}currentStatementRelease=d.release_id;return d;}).catch(e=>{requests.delete('index');throw e;}));
  return requests.get('index');
 }
 async function statements(symbol,{signal,refresh=false,expectedRelease}={}){
  if(!valid(symbol))throw Error('Invalid company symbol');
  if(signal?.aborted)throw abortError();
  const i=await withAbortSignal(index({refresh}),signal);
  if(expectedRelease&&i.release_id!==expectedRelease)throw Error('Company and statements use different releases. Reload the company page.');
  const entry=i.companies?.[symbol];
  if(!entry||entry.identity_status!=='RESOLVED'||!/^releases\/FSV1_[a-f0-9]+\/[A-Z0-9&_.-]+\.json$/.test(entry.path))throw Error('No verified company statements');
  const cacheKey=`${i.release_id}:${symbol}`;
  if(!refresh&&statementCache.has(cacheKey)){
   const cachedDoc=statementCache.get(cacheKey);
   if(!cachedDoc.default_scope)notice('financialAvailability','Verified financial statements are not available for this company yet. Current prices remain available.');
   return {ok:true,cached:true,release_id:i.release_id,json:async()=>cachedDoc};
  }
  if(refresh||!inflightStatements.has(cacheKey)){
   const loader=(async()=>{
    const r=await fetch('/financial-statements/'+entry.path,{cache:'no-cache'});if(!r.ok)throw Error('Statement payload unavailable');
    const raw=await r.arrayBuffer();if(await sha(raw)!==entry.sha256)throw Error('Statement integrity check failed');
    const d=JSON.parse(new TextDecoder().decode(raw));
    if(d.symbol!==symbol||d.release_id!==i.release_id||d.schema_version!=='1.0'||d.identity?.status!=='RESOLVED')throw Error('Statement identity mismatch');
    statementCache.set(cacheKey,d);
    return d;
   })().finally(()=>{inflightStatements.delete(cacheKey);});
   inflightStatements.set(cacheKey,loader);
  }
  const d=await withAbortSignal(inflightStatements.get(cacheKey),signal);
  if(!d.default_scope)notice('financialAvailability','Verified financial statements are not available for this company yet. Current prices remain available.');
  return {ok:true,cached:false,release_id:i.release_id,json:async()=>d};
 }
 async function readValuations(){
  let file='/financial-statements/valuation_public_index_v1.json',r=await fetch(file,{cache:'no-cache'});
  if(!r.ok){file='/financial-statements/valuation_gold_export.json';r=await fetch(file,{cache:'no-cache'});}if(!r.ok)throw Error('Valuation release unavailable');
  const raw=await r.arrayBuffer(),sidecar=await fetch(file+'.sha256',{cache:'no-cache'});
  if(!sidecar.ok||(await sidecar.text()).trim().split(/\s+/)[0]!==await sha(raw))throw Error('Valuation integrity check failed');
  const d=JSON.parse(new TextDecoder().decode(raw));
  if(d.contract_version!=='VALUATION_GOLD_V1.1.0'||!d.companies)throw Error('Unsupported valuation release');
  if(d.export_revision&&d.export_revision!=='VALUATION_PROVENANCE_V4')throw Error('Unsupported valuation export revision ('+d.export_revision+'). Reload the page for the current release.');
  if(d.statement_release&&d.statement_release!==(await index()).release_id)throw Error('Valuation and financial releases do not match');
  if(d.market_sha256){
   const market=await marketSnapshot();
   if(d.market_as_of!==market.data.as_of||d.market_sha256!==market.digest)throw Error('Valuation and market snapshots do not match. Reload the company page.');
  }
  for(const [symbol,c] of Object.entries(d.companies)){
   if(c.symbol!==symbol)throw Error('Valuation identity mismatch');
   for(const cell of Object.values(c.metrics||{}))if(cell.status==='AVAILABLE'&&(!Number.isFinite(cell.value)||typeof cell.value!=='number'))throw Error('Invalid certified valuation value');
   if(d.policy_version!=='VALUATION_INPUTS_CERT_V3'){
    for(const k of ['EV_EBITDA','EV_SALES','FCF_YIELD','DIVIDEND_YIELD'])if(c.metrics?.[k])c.metrics[k]={...c.metrics[k],status:'UNAVAILABLE',value:null,reason:'REVALIDATION_REQUIRED'};
    c.status='HOLD';
   }
  }
  return {ok:true,json:async()=>d};
 }
 async function valuations(){
  if(!requests.has('valuations'))requests.set('valuations',readValuations().catch(e=>{requests.delete('valuations');throw e;}));
  return requests.get('valuations');
 }
 function overlayCurrentFinancials(stocks,valuation,session){
  if(valuation&&(valuation.valuation_date!==session||valuation.coverage_complete!==true))throw Error('Current valuation population/date mismatch');
  const result={};
  for(const [symbol,source] of Object.entries(stocks)){
   const company=valuation?.companies[symbol],r={...source,ratio_status:{...source.ratio_status}};
   if(company&&company.identity_status!=='RESOLVED')for(const field of ['roe','roce','debt_to_equity','current_ratio']){r[field]=null;r.ratio_status[field]={status:'UNAVAILABLE',reason:'UNRESOLVED_CURRENT_IDENTITY'};}
   for(const [key,field] of [['P_E','pe'],['P_B','pb']]){
    const cell=company?.metrics[key];r[field]=cell?.status==='AVAILABLE'&&Number.isFinite(cell.value)?cell.value:null;
    r.ratio_status[field]=cell||{status:'UNAVAILABLE',reason:'CURRENT_VALUATION_UNAVAILABLE'};
   }
   const mcap=company?.metrics.MARKET_CAP;r.market_cap_crore=mcap?.status==='AVAILABLE'?mcap.value/1e7:null;
   r.pe_price_as_of=company?.valuation_date||null;result[symbol]=r;
  }
  return result;
 }
 async function priceHistory(symbol,expectedDate,{signal,refresh=false}={}){
  if(!valid(symbol))throw Error('Invalid company symbol');
  if(refresh){requests.delete('market');requests.delete('history');historyCache.clear();historyInflight.clear();}
  const market=await marketIndex(),row=market.stocks.find(x=>x[0]===symbol);
  if(!row||(expectedDate&&expectedDate!==row[6]))throw Error('Price history does not match this page’s quote');
  if(!requests.has('history'))requests.set('history',fetch('/price-history/index.json',{cache:'no-cache',signal}).then(async r=>{if(!r.ok)throw Error('Price history is not published');return r.json();}).catch(e=>{requests.delete('history');throw e;}));
  const i=await withAbortSignal(requests.get('history'),signal),entry=i.companies?.[symbol];
  if(i.contract!=='PRICE_HISTORY_V1'||i.as_of!==market.as_of||entry?.status!=='AVAILABLE')throw Error('No matching published price history');
  if(entry.path!==`price-history/releases/${i.release_id}/${symbol}.json`||!/^PHV1_[a-f0-9]{24}$/.test(i.release_id))throw Error('Invalid price history path');
  const cacheKey=`${i.release_id}:${symbol}:${row[6]}`;
  if(!refresh){
   const cached=lruGet(historyCache,cacheKey);
   if(cached)return cached;
   if(historyInflight.has(cacheKey))return withAbortSignal(historyInflight.get(cacheKey),signal);
  }
  const promise=(async()=>{
   const r=await fetch('/'+encodeAssetPath(entry.path),{cache:'no-cache',signal});if(!r.ok)throw Error('Price series unavailable');const raw=await r.arrayBuffer();
   if(await sha(raw)!==entry.sha256)throw Error('Price history integrity check failed');
   const h=JSON.parse(new TextDecoder().decode(raw));
   if(h.contract!=='PRICE_HISTORY_V1'||!Array.isArray(h.candles)||h.symbol!==symbol||h.release_id!==i.release_id||h.candles.length!==entry.count||h.candles.length<2)throw Error('Price series identity mismatch');
   let previous='';for(const c of h.candles){if(!/^\d{4}-\d{2}-\d{2}$/.test(c.time)||c.time<=previous||!Number.isFinite(c.close)||c.close<=0)throw Error('Invalid price series');previous=c.time;}
   const last=h.candles.at(-1);if(last.time!==row[6]||Math.abs(last.close-row[2])>0.011)throw Error('Price history does not match current quote');
   for(const c of h.candles)if(['open','high','low','volume'].some(k=>k in c)&&(!['open','high','low','volume'].every(k=>Number.isFinite(c[k]))||Math.min(c.open,c.high,c.low)<=0||c.volume<0||c.high<Math.max(c.open,c.low,c.close)||c.low>Math.min(c.open,c.high,c.close)))throw Error('Invalid OHLC series');
   const snapshot=h.market_snapshot;
   if(snapshot&&(snapshot.price?.as_of!==row[6]||snapshot.price?.close!==row[2]||snapshot.history?.last_session!==row[6]||snapshot.history?.sessions_available!==entry.count))throw Error('Market snapshot does not match current quote');
   const result={symbol,release_id:i.release_id,candles:h.candles,market_snapshot:snapshot||null,history:{first_session:entry.first,last_session:entry.last,sessions_available:entry.count,...(snapshot?.history||{})}};
   lruSet(historyCache,cacheKey,result,HISTORY_CACHE_MAX);
   return result;
  })();
  historyInflight.set(cacheKey,promise);
  try{return await withAbortSignal(promise,signal);}finally{historyInflight.delete(cacheKey);}
 }
 async function stock(symbol,{signal}={}){
  if(!valid(symbol))throw Error('Invalid company symbol');
  const shard=symbol.slice(0,2).replace(/[^A-Z0-9]/g,'_').padEnd(2,'_');
  const r=await fetch('/stocks/'+shard+'/'+encodeURIComponent(symbol)+'.json',{cache:'no-cache',signal});
  if(!r.ok)throw Error('Company dossier unavailable');const d=await r.json();if(d.symbol!==symbol)throw Error('Dossier identity mismatch');
  if(d.shard_contract_version==='PUBLIC_STOCKS_V3'&&d.market_data_owner!=='CANONICAL_MARKET_AND_VALUATION_EXPORTS')throw Error('Mixed shard contract mismatch. Reload the page.');
  const market=await marketIndex(),row=market.stocks.find(x=>x[0]===symbol);
  if(!row)throw Error('Company is outside the current published market universe');
  d.sector=row[5]||'Sector awaiting verification';d.industry=d.industry==='EQ'?'Industry awaiting verification':d.industry;
  d.metric_availability={...d.ratios_status};
  d.market_session_date=market.as_of;
  // Strip any mutable market-dependent fields even if an un-migrated shard is loaded.
  if(d.v2_canonical&&typeof d.v2_canonical==='object'){
   d.v2_canonical={...d.v2_canonical};
   delete d.v2_canonical.valuation;delete d.v2_canonical.price;delete d.v2_canonical.market;
   delete d.v2_canonical.candles;delete d.v2_canonical.range;delete d.v2_canonical.metrics;delete d.v2_canonical.risk_model;
  }
  // Price-dependent values must never inherit an older dossier price basis.
  for(const key of ['pe','pb','market_cap','market_cap_crore']){d[key]=null;d.metric_availability[key]={status:'UNAVAILABLE',reason:'CURRENT_VALUATION_UNAVAILABLE'};}
  d.ratios_status={...d.ratios_status,pe:d.metric_availability.pe,pb:d.metric_availability.pb};
  d.price={close:null,as_of:null,type:'EOD_CLOSE'};d.cmp=null;d.price_as_of=null;d.candles=[];
  d.range={};d.metrics={};d.risk_model={};d.history=null;d.analytics_status=null;d.analytics_reason=null;d.data_provenance=null;
  if(row&&Number.isFinite(row[2])&&/^\d{4}-\d{2}-\d{2}$/.test(row[6])){
   d.price={close:row[2],as_of:row[6],type:'EOD_CLOSE'};
   d.cmp=row[2];d.price_as_of=row[6];
  }
  try{
   const history=await priceHistory(symbol,row[6],{signal});Object.assign(d,history);
   if(history.market_snapshot){
    const snapshot=history.market_snapshot;
    d.price={...snapshot.price};d.range={...snapshot.range};d.metrics={...snapshot.metrics};d.risk_model={...snapshot.risk_model};
    d.analytics_status=snapshot.analytics_status||null;d.analytics_reason=snapshot.analytics_reason||null;d.data_provenance=snapshot.data_provenance||null;
   }
  }
  catch(e){if(e.name==='AbortError')throw e;d.candles=[];d.history=null;d.range={};d.metrics={};d.risk_model={};d.analytics_status=null;d.analytics_reason=null;d.data_provenance=null;d.history_error=e.message;}
  d.range_compatible=isRangeCompatible(d.range,d.price,market.as_of);
  try{
   const valuation=await(await valuations()).json(),company=valuation.companies[symbol];
   if(company&&valuation.valuation_date===market.as_of){
    for(const [key,field] of [['MARKET_CAP','market_cap'],['P_E','pe'],['P_B','pb']]){
     const cell=company.metrics[key];d[field]=cell?.status==='AVAILABLE'?cell.value:null;d.metric_availability[field]=cell;
    }
    d.market_cap_crore=Number.isFinite(d.market_cap)?d.market_cap/1e7:null;
    d.ratios_status.pe=d.metric_availability.pe;d.ratios_status.pb=d.metric_availability.pb;d.ratios_status.market_cap=d.metric_availability.market_cap;
    d.valuation_as_of=company.valuation_date;
    if(company.identity_status&&company.identity_status!=='RESOLVED'){
     for(const key of ['roe','roce','revenue','pat','eps','net_margin_pct','bvps','debt_to_equity','current_ratio']){d[key]=null;d.metric_availability[key]={status:'UNAVAILABLE',reason:'UNRESOLVED_CURRENT_IDENTITY'};}
     notice('financialAvailability','Financial identity is awaiting verification. Market prices remain available.');
    }
   }else notice('valuationAvailability','Current prices and valuation figures have different dates. Valuation figures use '+(company?.valuation_date||valuation.valuation_date||'an older snapshot')+'.');
  }catch(e){if(e.name==='AbortError')throw e;d.valuation_error=e.message;notice('valuationAvailability','Current valuation data could not be verified. Price-dependent ratios and market capitalization are unavailable.');}
  for(const key of ['revenue','net_margin_pct','bvps'])d.metric_availability[key]={status:Number.isFinite(d[key])?'AVAILABLE':'UNAVAILABLE',reason:'MISSING_CERTIFIED_INPUT'};
  if(!Number.isFinite(d.price.close))notice('quoteAvailability','A published price snapshot is unavailable for this company.');
  else if(row[6]!==market.as_of)notice('quoteAvailability','Last available quote: '+row[6]+'. No quote is available for this company in the current session.');
  return {ok:true,json:async()=>d};
 }
 async function readBenchmark(indexName='NIFTY50',returnVariant='PRICE_RETURN'){
  const wantedBase=String(indexName||'NIFTY50').toUpperCase().replace(/\s+/g,'');
  const wantedVar=String(returnVariant||'PRICE_RETURN').toUpperCase().trim();
  const wantedKey=wantedBase.endsWith('_TRI')?wantedBase:(wantedVar==='TOTAL_RETURN'?`${wantedBase}_TRI`:wantedBase);
  const unavail=(reason,extra={})=>({contract:'BENCHMARK_INDEX_V1',index_name:wantedKey,return_variant:wantedVar,status:'UNAVAILABLE',reason,series:[],...extra});
  const idxRes=await fetch('/price-history/benchmark/index.json',{cache:'no-cache'});
  if(!idxRes.ok)return unavail('BENCHMARK_NOT_PUBLISHED');
  const rootMeta=await idxRes.json();
  const meta=rootMeta?.benchmarks?.[wantedKey]||(rootMeta?.index_name===wantedKey&&rootMeta?.return_variant===wantedVar?rootMeta:null);
  if(!meta||meta.contract!=='BENCHMARK_INDEX_V1'||meta.index_name!==wantedKey||meta.return_variant!==wantedVar
     ||!/^price-history\/benchmark\/[a-z0-9_]+_v1\.json$/.test(meta.path||'')||!/^[a-f0-9]{64}$/.test(meta.sha256||''))return unavail('INVALID_BENCHMARK_MANIFEST');
  const market=await marketIndex();
  if(meta.expected_session!==market.as_of){
   return unavail('BENCHMARK_SESSION_MISMATCH',{expected_session:meta.expected_session,latest_session:meta.latest_session||null});
  }
  if(meta.status!=='AVAILABLE'){
   return unavail(meta.reason||'BENCHMARK_STALE_OR_GAPPED',{latest_session:meta.latest_session||null,missing_count:meta.missing_count??null,expected_session:meta.expected_session||null});
  }
  const res=await fetch('/'+meta.path,{cache:'no-cache'});
  if(!res.ok)return unavail('BENCHMARK_PAYLOAD_MISSING');
  const raw=await res.arrayBuffer();
  if(await sha(raw)!==String(meta.sha256).toLowerCase())return unavail('BENCHMARK_INTEGRITY_FAILED');
  const doc=JSON.parse(new TextDecoder().decode(raw));
  if(doc?.contract!==meta.contract||doc.index_name!==meta.index_name||doc.return_variant!==meta.return_variant
     ||doc.expected_session!==meta.expected_session||doc.status!=='AVAILABLE'
     ||!Array.isArray(doc.series)||!doc.series.length||doc.series.length!==meta.count){
   return unavail(doc?.reason||'BENCHMARK_UNAVAILABLE',{latest_session:doc?.latest_session||null,missing_count:doc?.missing_count??null});
  }
  let prev='';
  for(const row of doc.series){
   if(!row||!/^\d{4}-\d{2}-\d{2}$/.test(row.time)||row.time<=prev||!Number.isFinite(row.close)||row.close<=0){
    return unavail('INVALID_BENCHMARK_SERIES');
   }
   prev=row.time;
  }
  if(market?.as_of&&doc.series.at(-1).time!==market.as_of){
   return unavail('BENCHMARK_STALE_FOR_MARKET_SESSION',{latest_session:doc.series.at(-1).time,expected_session:market.as_of});
  }
  return doc;
 }
 async function benchmark({indexName='NIFTY50',returnVariant='PRICE_RETURN',refresh=false}={}){
  const key=`benchmark:${String(indexName).toUpperCase()}:${String(returnVariant).toUpperCase()}`;
  if(refresh)requests.delete(key);
  if(!requests.has(key)){
   requests.set(key,readBenchmark(indexName,returnVariant).catch(e=>({contract:'BENCHMARK_INDEX_V1',index_name:indexName,return_variant:returnVariant,status:'UNAVAILABLE',reason:e?.message||'BENCHMARK_LOAD_FAILED',series:[]})));
  }
  return requests.get(key);
 }
 function error(message){
  let box=document.getElementById('researchDataError');if(!box){box=document.createElement('p');box.id='researchDataError';box.setAttribute('role','alert');box.style.cssText='padding:16px;border:1px solid #a04b24;background:#fff4e7;color:#623314';(document.querySelector('main')||document.body).prepend(box);}box.textContent=message+' — retry by reloading this page. No example values should be used as company data.';
 }
 async function priceHistoryExtended(symbol,expectedDate,{signal}={}){
  if(!valid(symbol))throw Error('Invalid company symbol');
  if(!requests.has('history_extended'))requests.set('history_extended',fetch('/price-history/extended/index.json',{cache:'no-cache',signal}).then(async r=>{if(!r.ok)throw Error('Extended history unavailable');return r.json();}).catch(e=>{requests.delete('history_extended');throw e;}));
  const i=await withAbortSignal(requests.get('history_extended'),signal),entry=i.companies?.[symbol];
  if(i.contract!=='PRICE_HISTORY_EXTENDED_V1'||entry?.status!=='AVAILABLE'||!/^PHE1_[a-f0-9]{24}$/.test(i.release_id))throw Error('Extended history not available');
  if(entry.path!==`price-history/extended/releases/${i.release_id}/${symbol}.json`)throw Error('Invalid extended history path');
  if(expectedDate && entry.last!==expectedDate)throw Error('Extended history quote date mismatch');
  const cacheKey=`ext:${i.release_id}:${symbol}:${entry.sha256}`;
  const cached=lruGet(historyCache,cacheKey);if(cached)return cached;
  const r=await fetch('/'+encodeAssetPath(entry.path),{cache:'no-cache',signal});if(!r.ok)throw Error('Extended series unavailable');
  const raw=await r.arrayBuffer();if(await sha(raw)!==entry.sha256)throw Error('Extended history integrity check failed');
  const h=JSON.parse(new TextDecoder().decode(raw));
  if(h.contract!=='PRICE_HISTORY_EXTENDED_V1'||h.symbol!==symbol||!Array.isArray(h.candles)||h.candles.length!==entry.count||h.candles.length<2)throw Error('Extended series identity mismatch');
  let prev='';for(const c of h.candles){if(!/^\d{4}-\d{2}-\d{2}$/.test(c.time)||c.time<=prev||!Number.isFinite(c.close)||c.close<=0)throw Error('Invalid extended series');prev=c.time;}
  if(h.release_id!==i.release_id||h.price_basis!==entry.price_basis||
     h.candles[0].time!==entry.first||h.candles.at(-1).time!==entry.last||
     h.as_of!==entry.last||h.quote_date!==entry.last||entry.last>i.as_of)
    throw Error('Extended history release or quote mismatch');
  const out={symbol,release_id:i.release_id,price_basis:h.price_basis||entry.price_basis||'UNAVAILABLE',candles:h.candles,first:entry.first,last:entry.last,count:entry.count};
  lruSet(historyCache,cacheKey,out,HISTORY_CACHE_MAX);
  return out;
 }
 async function corporateActions(symbol,{signal}={}){
  if(!valid(symbol))throw Error('Invalid company symbol');
  if(!requests.has('ca_index'))requests.set('ca_index',fetch('/corporate-actions/index.json',{cache:'no-cache',signal}).then(async r=>{if(!r.ok)throw Error('Corporate actions unavailable');return r.json();}).catch(e=>{requests.delete('ca_index');throw e;}));
  const idx=await withAbortSignal(requests.get('ca_index'),signal);
  if(idx.contract!=='CORPORATE_ACTIONS_V1'||!idx.buckets)throw Error('Invalid corporate actions index');
  const head=symbol.slice(0,1).toUpperCase();
  const bucket=/^[A-Z0-9]$/.test(head)?head:'_';
  const meta=idx.buckets[bucket];
  if(!meta)return {symbol,latest_ex_date:idx.latest_ex_date||null,coverage_note:idx.coverage_note||'',items:[]};
  const bKey='ca_bucket:'+meta.sha256;
  if(!requests.has(bKey)){
   requests.set(bKey,(async()=>{
    if(!/^corporate-actions\/buckets\/[A-Z0-9_]\.json$/.test(meta.path||'')||!/^[a-f0-9]{64}$/.test(meta.sha256||''))throw Error('Invalid corporate actions bucket');
    const r=await fetch('/'+meta.path,{cache:'no-cache',signal});if(!r.ok)throw Error('Corporate actions bucket unavailable');
    const raw=await r.arrayBuffer();if(await sha(raw)!==meta.sha256)throw Error('Corporate actions checksum failed');
    return JSON.parse(new TextDecoder().decode(raw));
   })().catch(e=>{requests.delete(bKey);throw e;}));
  }
  const bucketDoc=await withAbortSignal(requests.get(bKey),signal);
  return {symbol,latest_ex_date:idx.latest_ex_date||null,coverage_note:idx.coverage_note||'',items:Array.isArray(bucketDoc?.[symbol])?bucketDoc[symbol]:[]};
 }
 root.StockerboardData={statements,valuations,stock,priceHistory,priceHistoryExtended,corporateActions,benchmark,institutionalOwnership,error,notice,reasonText,annotateMetrics,initialFinancialView,overlayCurrentFinancials,isRangeCompatible,groupFilings,clearCache};
 if(typeof module!=='undefined')module.exports={valid,reasonText,initialFinancialView,overlayCurrentFinancials,isRangeCompatible,groupFilings,benchmark,clearCache};
})(typeof window!=='undefined'?window:globalThis);
