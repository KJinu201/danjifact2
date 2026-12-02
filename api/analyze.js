/* 단지팩트 AI 후기 분석 서버 함수 (Vercel)
   POST /api/analyze  {"text":"개인정보를 가린 후기 글"}
   → 200 {"text":"AI가 낸 JSON 글","model":"...","ms":1234}
   → 오류 {"error":{"code":"...","message":"..."}}

   왜 만들었나(11/30): 방문자가 자기 AI 키를 넣지 않아도 분석이 되게 한다.
   - AI 키는 Vercel 환경변수 GEMINI_API_KEY에만 있다. 코드·저장소·브라우저로 나가지 않는다.
   - 프롬프트는 서버가 만든다. 브라우저는 후기 글만 보낼 수 있어, 이 주소를 아무 질문이나 하는 무료 AI로 쓸 수 없다.
   - 글을 저장하거나 기록(log)에 남기지 않는다. 기록에는 글자 수와 결과 코드만 남긴다.
   - 요청 제한: 한 사람(IP)당 1분 5번·하루 40번, 서버 전체 하루 500번(환경변수로 바꿀 수 있음).
     서버 인스턴스마다 따로 세므로 대략적인 제한이다. 진짜 상한은 Gemini 무료 등급 한도이고,
     결제 정보를 등록하지 않은 무료 키를 쓰면 한도를 넘어도 요금이 나오지 않고 429만 난다. */
'use strict';

var MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
var PER_MIN = +process.env.LIMIT_PER_MIN || 5;
var PER_DAY = +process.env.LIMIT_PER_DAY || 40;
var ALL_DAY = +process.env.LIMIT_ALL_DAY || 500;
var TIMEOUT = 40000;          // 브라우저는 45초까지 기다리므로 그보다 짧게
var MAX_LEN = 1200;           // 화면은 1,000자까지 받는다. 가림 표시('(이메일 가림)')로 조금 길어질 수 있어 여유를 둠

/* 허용 주소: 배포 주소 danjifact2.vercel.app·제출판 danjifact.vercel.app(각각의 미리보기 주소 포함), 로컬 개발, 파일로 연 index.html(Origin: null) */
var EXTRA = (process.env.ALLOWED_ORIGINS || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
function allowedOrigin(o) {
  if (!o) return false;
  if (o === 'null') return true;
  if (/^https:\/\/danjifact2?(-[a-z0-9-]+)?\.vercel\.app$/.test(o)) return true;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o)) return true;
  return EXTRA.indexOf(o) >= 0;
}

/* ---------- 요청 제한(메모리) ---------- */
var hits = {}, dayKey = '', dayAll = 0;
function today() { return new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); }   // 한국 날짜 기준
function limitCheck(ip) {
  var d = today(), now = Date.now();
  if (d !== dayKey) { dayKey = d; dayAll = 0; hits = {}; }
  var h = hits[ip] || (hits[ip] = { min: [], day: 0 });
  h.min = h.min.filter(function (t) { return now - t < 60e3; });
  if (dayAll >= ALL_DAY) return { code: 'LIMIT_ALL_DAY', message: '오늘 기본 AI 사용량이 다 찼다. 내일 다시 쓰거나, 키 설정에 본인 키를 넣으면 바로 쓸 수 있다.' };
  if (h.day >= PER_DAY) return { code: 'LIMIT_DAY', message: '오늘 이 기기에서 쓸 수 있는 분석 횟수(' + PER_DAY + '번)를 다 썼다. 키 설정에 본인 키를 넣으면 계속 쓸 수 있다.' };
  if (h.min.length >= PER_MIN) return { code: 'LIMIT_MIN', message: '1분에 ' + PER_MIN + '번까지 분석할 수 있다. 잠시 뒤 다시 누른다.', retry: Math.ceil((60e3 - (now - h.min[0])) / 1000) };
  h.min.push(now); h.day++; dayAll++;
  return null;
}

/* ---------- 화면(index.html)과 같은 규칙 ---------- */
/* maskText·buildPrompt는 index.html의 같은 이름 함수와 글자까지 같아야 한다(시험에서 비교). */
function maskText(t){
  var n=0;
  var rep=function(m){n++;return m.replace(/\d/g,'○')};
  t=t.replace(/\d{1,4}\s*동\s*\d{1,4}\s*호/g,rep);
  t=t.replace(/(^|[^\d○])(\d{3,4}\s*호)(?![\d])/g,function(m,a,b){return a+rep(b)});
  t=t.replace(/(^|[^\d])(0\d{1,2}[-.\s]?\d{3,4}[-.\s]?\d{4})(?!\d)/g,function(m,a,b){return a+rep(b)});
  t=t.replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g,function(){n++;return '(이메일 가림)'});
  return {text:t,count:n};
}
function buildPrompt(text){
  return '너는 아파트 거주 후기를 항목별로 나누는 도구다. 아래 후기에 적힌 내용만 근거로 판단하고 추측하지 않는다.\n'+
  '항목 키와 뜻:\n'+
  '- parking(주차): 주차 자리 수, 자리 부족, 이중주차, 주차장 구조와 출입, 주차 요금\n'+
  '- fee(관리비): 관리비, 난방비 등 달마다 내는 비용의 수준\n'+
  '- transit(교통): 지금 이용할 수 있는 지하철과 버스, 역까지 거리, 출퇴근 편의\n'+
  '- noise(소음): 층간소음, 도로·철도·공사 소음, 방음\n'+
  '- maintenance(관리 상태): 관리사무소 응대, 경비와 보안, 청소, 시설 수리와 유지, 조경을 손질하고 관리하는 모습\n'+
  '- convenience(생활 편의): 단지 주변 상가·마트·병원·학교·학원, 단지 안 커뮤니티·편의시설(피트니스, 독서실 등)\n'+
  '- nature(자연·환경): 공원·하천·산책로·녹지, 단지 조경(나무와 정원이 잘 꾸며져 있음), 전망과 경관, 공기, 주변 분위기\n'+
  '항목 구분 규칙: 한 구절은 가장 알맞은 한 항목에만 쓴다. 한 문장이 여러 항목을 말하면 항목마다 해당 구절만 따로 복사한다. 산책로와 공원은 생활 편의가 아니라 자연·환경이다. 커뮤니티 시설이 있다는 이야기는 관리 상태가 아니라 생활 편의이고, 그 시설을 관리하는 모습을 말할 때만 관리 상태다. 조경이 좋다, 잘 되어 있다는 이야기는 자연·환경이고, 가지치기·낙엽 청소처럼 조경을 손질하는 모습을 말할 때만 관리 상태다.\n'+
  '시점 구분 규칙: rating과 evidence에는 지금 살면서 겪는 일이나 이미 확인되는 사실만 쓴다. 개통·입주·재건축·개발 예정, 호재, 기대, 전망, 소문처럼 아직 일어나지 않은 일은 평가에 쓰지 않고 future에 따로 복사한다. 한 항목에 현재 이야기는 없고 기대만 있으면 mentioned는 false로 하고 future만 채운다.\n'+
  '각 항목마다\n- mentioned: 후기에 그 항목에 대한 현재 경험이나 사실이 있으면 true, 없으면 false\n- rating: mentioned가 true면 "좋음", "보통", "나쁨" 중 하나, false면 null\n'+
  '- evidence: mentioned가 true면 근거를 후기에서 글자 그대로 복사(고치거나 바꿔 쓰지 않음). 문장 전체나 그 일부 구절을 복사한다. 없으면 ""\n'+
  '- future: 아직 일어나지 않은 일(호재, 예정, 기대)을 말한 구절을 후기에서 글자 그대로 복사, 없으면 ""\n'+
  '- reply: 후기에 [답글]이 있을 때만 쓴다. 답글에서 이 항목에 대한 거주 경험이나 구체 수치(시간, 거리, 금액, 횟수)를 말한 구절을 글자 그대로 복사. 물음표로 끝나는 질문은 넣지 않는다. 없으면 ""\n'+
  'summary: 이 후기 작성자가 한 말을 60자 이내 한 문장으로 요약한다. 단지를 단정하는 문장("~한 아파트입니다", "~한 단지다")으로 쓰지 말고 "작성자는 ~를 좋게 평가한다"처럼 후기의 의견으로 쓴다. 후기에 없는 "매우", "최고" 같은 강조를 더하지 않는다. 답글이 있으면 답글 내용도 반영한다. 호재와 기대를 이미 된 일처럼 쓰지 않는다.\n'+
  (/^\[답글\]/m.test(text)?'이 후기는 한 게시글([글])과 그 답글([답글])을 모은 것이다. 질문, 맞장구, 감탄은 평가 근거로 쓰지 않는다. 거주 경험이나 사실을 말한 문장만 쓴다. 글의 구절은 evidence에, 답글의 구절은 reply에 따로 복사하고 같은 구절을 둘 다에 쓰지 않는다. 글과 답글 어느 쪽에든 현재 경험이 있으면 mentioned는 true, 둘 다 없으면 false다. rating은 글과 답글을 함께 보고 정하며, 서로 다르면 경험을 구체적으로 말한 쪽을 따른다. 답글에 시간·거리·금액 같은 구체 수치가 있으면 반드시 reply에 넣는다.\n':'')+
  'JSON만 출력한다. 형식: {"items":{"parking":{"mentioned":true,"rating":"나쁨","evidence":"...","future":"","reply":""},"fee":{...},"transit":{...},"noise":{...},"maintenance":{...},"convenience":{...},"nature":{...}},"summary":"..."}\n'+
  '후기:\n"""\n'+text+'\n"""';
}
function geminiConfig(model){
  var g={temperature:0,responseMimeType:'application/json',maxOutputTokens:3072};
  if(/^gemini-3/.test(model)&&!/flash-lite/.test(model)) g.thinkingConfig={thinkingLevel:'low'};
  return g;
}

/* ---------- 응답 도우미 ---------- */
function send(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}
function fail(res, status, code, message, extra) {
  var e = { code: code, message: message };
  if (extra) for (var k in extra) e[k] = extra[k];
  send(res, status, { error: e });
}
function readBody(req) {
  if (req.body !== undefined) {                       // Vercel이 JSON을 미리 읽어 둔 경우
    if (typeof req.body === 'string') { try { return Promise.resolve(JSON.parse(req.body)); } catch (e) { return Promise.resolve(null); } }
    return Promise.resolve(req.body);
  }
  return new Promise(function (ok) {
    var b = '', over = false;
    req.on('data', function (c) { b += c; if (b.length > 20000) { over = true; req.destroy(); } });
    req.on('end', function () { if (over) return ok(null); try { ok(JSON.parse(b)); } catch (e) { ok(null); } });
    req.on('error', function () { ok(null); });
  });
}
function clientIp(req) {
  var h = req.headers;
  return String(h['x-real-ip'] || (h['x-forwarded-for'] || '').split(',')[0] || (req.socket && req.socket.remoteAddress) || '?').trim();
}

/* ---------- 본체 ---------- */
module.exports = async function handler(req, res) {
  var origin = req.headers.origin;
  if (allowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  res.setHeader('Vary', 'Origin');
  if (req.method === 'OPTIONS') { res.statusCode = allowedOrigin(origin) ? 204 : 403; return res.end(); }
  if (req.method !== 'POST') return fail(res, 405, 'METHOD', 'POST로만 부른다.');
  if (!allowedOrigin(origin)) return fail(res, 403, 'ORIGIN', '이 주소에서는 단지팩트 기본 AI를 쓸 수 없다. 키 설정에 본인 키를 넣는다.');

  var key = process.env.GEMINI_API_KEY;
  if (!key) return fail(res, 503, 'NO_SERVER_KEY', '서버에 AI 키가 설정되지 않았다. 키 설정에 본인 키를 넣으면 쓸 수 있다.');

  var body = await readBody(req);
  var text = body && typeof body.text === 'string' ? body.text.trim() : '';
  if (text.length < 20) return fail(res, 400, 'BAD_INPUT', '후기는 20자 이상이어야 한다.');
  if (text.length > MAX_LEN) return fail(res, 400, 'BAD_INPUT', '후기는 1,000자까지 받는다.');
  text = maskText(text).text;                          // 화면에서 가렸어도 한 번 더 가림

  var lim = limitCheck(clientIp(req));
  if (lim) {
    if (lim.retry) res.setHeader('Retry-After', String(lim.retry));
    console.log('analyze limit', lim.code);
    return fail(res, 429, lim.code, lim.message, { limit: true });
  }

  var started = Date.now();
  var ctl = new AbortController(), timer = setTimeout(function () { ctl.abort(); }, TIMEOUT);
  var up, upBody;
  try {
    up = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(MODEL) + ':generateContent', {
      method: 'POST', signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: buildPrompt(text) }] }], generationConfig: geminiConfig(MODEL) })
    });
    upBody = await up.text();
  } catch (e) {
    clearTimeout(timer);
    var late = e && e.name === 'AbortError';
    console.log('analyze upstream', late ? 'timeout' : 'network');
    return fail(res, 504, late ? 'AI_TIMEOUT' : 'AI_NETWORK', late ? 'AI 서비스가 ' + (TIMEOUT / 1000) + '초 안에 응답하지 않았다.' : '서버가 AI 서비스에 연결하지 못했다.');
  }
  clearTimeout(timer);
  console.log('analyze', text.length + '자', 'gemini', up.status, (Date.now() - started) + 'ms');

  if (!up.ok) {
    var detail = ''; try { var j = JSON.parse(upBody); detail = (j.error && j.error.message) || ''; } catch (x) {}
    if (up.status === 429 && /per ?day/i.test(upBody)) return fail(res, 429, 'AI_QUOTA_DAY', '오늘 기본 AI(Gemini 무료 등급) 한도가 다 찼다. 내일 다시 쓰거나 키 설정에 본인 키를 넣는다.', { limit: true });
    if (up.status === 429 || up.status === 500 || up.status === 503) return fail(res, 503, 'AI_BUSY', 'AI 서비스가 바쁘다(' + up.status + ').');
    if (up.status === 400 || up.status === 401 || up.status === 403 || up.status === 404)
      return fail(res, 502, 'SERVER_CONFIG', '서버의 AI 설정에 문제가 있다(' + up.status + '). 키 설정에 본인 키를 넣으면 쓸 수 있다.', { detail: detail.slice(0, 120) });
    return fail(res, 502, 'AI_ERROR', 'AI 서비스 오류(' + up.status + ').');
  }
  var out = '';
  try {
    var g = JSON.parse(upBody);
    out = ((((g.candidates || [])[0] || {}).content || {}).parts || []).map(function (p) { return p.text || ''; }).join('');
  } catch (e) { out = ''; }
  send(res, 200, { text: out, model: MODEL, ms: Date.now() - started });
};
module.exports.maskText = maskText;        // 시험용
module.exports.buildPrompt = buildPrompt;  // 시험용
