/*!
 * SnParser - Tách SN từ nội dung quét mã 2D + đối chiếu với chuỗi SN in kèm
 *
 * Chạy được ở 3 nơi, dùng cùng một file:
 *   - Trình duyệt:        <script src="sn-parser.js"></script>  -> SnParser.parse(...)
 *   - Google Apps Script: dán vào file SnParser.gs               -> SnParser.parse(...)
 *   - Node.js:            const SnParser = require('./sn-parser.js')
 *
 * Cách dùng nhanh:
 *   var r = SnParser.parse(rawScan, { printed: 'ABC123', modelCodes: [...], knownSNs: [...] });
 *   r.action: 'accept' | 'ask_printed' | 'conflict' | 'reject'
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(); }
  else { root.SnParser = factory(); }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var GS = '\x1D'; // ký tự phân tách nhóm của GS1

  // ===================== CẤU HÌNH =====================
  var CONFIG = {
    minLen: 6,   // SN ngắn hơn mức này bị coi là không hợp lệ
    maxLen: 32,
    // Quy tắc theo hãng: thêm khi gặp định dạng mới. Mỗi quy tắc là regex áp lên MỘT token SN.
    // Ví dụ (minh họa, KHÔNG phải định dạng thật của hãng nào):
    //   { brand: 'HangA', regex: /^TS\d{10}$/ }
    brandRules: [],
    // Truyền thêm lúc gọi parse(): modelCodes (mã model để loại), knownSNs (SN đã biết, ví dụ từ phiếu nhập)
  };

  // Tên khóa được coi là "số serial" (đã chuẩn hóa: chữ thường, bỏ ký tự đặc biệt)
  var SN_KEYS = ['sn', 'serial', 'serialno', 'serialnumber', 'sno', 'seri', 'soseri', 'maseri', 'serialnum'];

  // ===================== TIỆN ÍCH =====================
  function squash(s) { return String(s == null ? '' : s).toUpperCase().replace(/[^A-Z0-9]/g, ''); }

  // Gộp các ký tự dễ nhầm khi đọc/gõ tay: O->0, I/L->1, S->5, B->8, Z->2
  function fold(s) {
    return squash(s).replace(/O/g, '0').replace(/[IL]/g, '1').replace(/S/g, '5').replace(/B/g, '8').replace(/Z/g, '2');
  }

  function levenshtein(a, b) {
    var m = a.length, n = b.length, i, j;
    if (!m) return n;
    if (!n) return m;
    var prev = [], cur = [];
    for (j = 0; j <= n; j++) prev[j] = j;
    for (i = 1; i <= m; i++) {
      cur[0] = i;
      for (j = 1; j <= n; j++) {
        var cost = a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1;
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      }
      var tmp = prev; prev = cur; cur = tmp;
    }
    return prev[n];
  }

  function normKey(k) { return String(k).toLowerCase().replace(/[^a-z0-9]/g, ''); }

  function safeDecode(s) { try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch (e) { return s; } }

  function trimPunct(s) { return String(s).replace(/^[\-_.,;:]+|[\-_.,;:]+$/g, ''); }

  function isTokenLike(t) {
    return t.length >= CONFIG.minLen && t.length <= CONFIG.maxLen && /^[A-Za-z0-9][A-Za-z0-9\-_]*$/.test(t);
  }

  function toSet(arr, fn) {
    var o = {};
    (arr || []).forEach(function (x) { o[fn(x)] = true; });
    return o;
  }

  // Làm sạch nội dung thô từ máy quét
  function clean(raw) {
    var s = String(raw == null ? '' : raw);
    if (s.normalize) s = s.normalize('NFKC');                    // ký tự toàn chiều rộng -> ASCII
    s = s.replace(/[\u200B-\u200D\uFEFF]/g, '');                 // ký tự vô hình
    s = s.replace(/^\][A-Za-z][0-9A-Za-z]/, '');                 // tiền tố AIM của máy quét, ví dụ ]Q1, ]d2
    s = s.replace(/[\x00-\x08\x0B\x0C\x0E-\x1C\x1E\x1F\x7F]/g, ''); // ký tự điều khiển (giữ \t \n \r và GS)
    s = s.replace(/^[\s\x1D]+|[\s\x1D]+$/g, '');
    return s;
  }

  // ===================== CÁC CÁCH TÁCH SN =====================

  // 1) Đường link: ...?sn=XXXX hoặc đoạn cuối đường dẫn
  function fromUrl(s) {
    if (!/^(https?:\/\/|www\.)/i.test(s)) return null;
    var re = /[?&#;]([^=&#;\s]+)=([^&#;\s]*)/g, m;
    while ((m = re.exec(s))) {
      if (SN_KEYS.indexOf(normKey(safeDecode(m[1]))) >= 0) {
        var v = trimPunct(safeDecode(m[2]));
        if (v) return { sn: v, method: 'url_param' };
      }
    }
    var path = s.replace(/^[a-z]+:\/\/[^\/]+/i, '').replace(/^www\.[^\/]+/i, '').split(/[?#]/)[0];
    var segs = path.split('/').filter(Boolean);
    if (segs.length) {
      var last = safeDecode(segs[segs.length - 1]);
      if (isTokenLike(last)) return { sn: last, method: 'url_path' };
    }
    return null;
  }

  // 2) JSON: {"serialNumber":"..."}
  function findKey(o, depth) {
    if (!o || typeof o !== 'object' || depth > 4) return null;
    var k;
    for (k in o) {
      if (Object.prototype.hasOwnProperty.call(o, k) && SN_KEYS.indexOf(normKey(k)) >= 0 &&
          (typeof o[k] === 'string' || typeof o[k] === 'number')) return String(o[k]).trim();
    }
    for (k in o) {
      if (Object.prototype.hasOwnProperty.call(o, k)) {
        var r = findKey(o[k], depth + 1);
        if (r) return r;
      }
    }
    return null;
  }
  function fromJson(s) {
    if (!/^[\[{]/.test(s)) return null;
    var obj;
    try { obj = JSON.parse(s); } catch (e) { return null; }
    var v = findKey(obj, 0);
    return v ? { sn: v, method: 'json_key' } : null;
  }

  // 3) GS1 (AI 21 = số serial). Hỗ trợ dạng có ngoặc "(01)...(21)..." và dạng thô có ký tự GS.
  var GS1_FIXED = { '00': 18, '01': 14, '02': 14, '11': 6, '12': 6, '13': 6, '15': 6, '16': 6, '17': 6, '20': 2 };
  var GS1_VAR = { '10': 20, '21': 20, '22': 20, '30': 8, '37': 8,
                  '90': 30, '91': 30, '92': 30, '93': 30, '94': 30, '95': 30, '96': 30, '97': 30, '98': 30, '99': 30 };

  function fromGS1(s) {
    var ai = {}, warnings = [];
    if (/^\(\d{2,4}\)/.test(s)) {
      var re = /\((\d{2,4})\)([^(]*)/g, m, n = 0;
      while ((m = re.exec(s))) { ai[m[1]] = m[2].replace(/[\s\x1D]+$/, ''); n++; }
      if (!n) return null;
    } else {
      var looks = /^01\d{14}(?:10|11|17|21)/.test(s) || (s.indexOf(GS) >= 0 && /^(?:00|01|10|11|17|21)/.test(s));
      if (!looks) return null;
      var i = 0, guard = 0;
      while (i < s.length && guard++ < 20) {
        if (s.charAt(i) === GS) { i++; continue; }
        var code = s.substr(i, 2);
        if (GS1_FIXED[code]) {
          ai[code] = s.substr(i + 2, GS1_FIXED[code]);
          i += 2 + GS1_FIXED[code];
        } else if (GS1_VAR[code]) {
          var j = s.indexOf(GS, i + 2);
          var end = j < 0 ? s.length : j;
          var val = s.substring(i + 2, end);
          if (val.length > GS1_VAR[code]) {
            val = val.substr(0, GS1_VAR[code]);
            end = i + 2 + GS1_VAR[code];
            warnings.push('GS1 thiếu ký tự phân tách, kết quả có thể sai');
          }
          ai[code] = val;
          i = end;
        } else {
          return null; // AI lạ -> không phải GS1
        }
      }
    }
    if (ai['21']) return { sn: ai['21'], method: 'gs1_ai21', warnings: warnings, extra: ai };
    return null;
  }

  // 4) Có nhãn: "SN: ...", "S/N ...", "Serial No: ...", "Số seri: ..."
  var LABEL_RE = /(?:^|[^A-Z0-9])(?:S\s*\/\s*N|S\.\s*N\.?|SN|SERIAL\s*(?:NO\.?|NUMBER|NUM\.?|#)?|SER\.?\s*NO\.?|SNO|SỐ\s*SERI|SO\s*SERI|MÃ\s*SERI|MA\s*SERI|SERI)(?:\s*[:=#]\s*|\s+)([A-Z0-9][A-Z0-9\-_]{3,39})/i;
  function fromLabel(s) {
    var m = LABEL_RE.exec(s);
    if (!m) return null;
    var v = trimPunct(m[1]);
    return isTokenLike(v) ? { sn: v, method: 'label' } : null;
  }

  // 5) Chỉ có một chuỗi duy nhất
  function fromSingle(s) {
    if (/[\s\x1D]/.test(s)) return null;
    return isTokenLike(s) ? { sn: s, method: 'single_token' } : null;
  }

  // 6) Nhiều trường không nhãn: chấm điểm từng chuỗi để chọn cái giống SN nhất
  function scoreToken(tok, ctx) {
    var t = tok.toUpperCase(), sc = 0, i;
    var hasD = /\d/.test(t), hasL = /[A-Z]/.test(t);
    if (hasD && hasL) sc += 20; else if (hasD) sc += 8; else sc -= 40;
    if (t.length >= 10 && t.length <= 20) sc += 10;
    if (/^\d{4}[-_]?\d{2}[-_]?\d{2}$/.test(t) || /^\d{6}$/.test(t)) sc -= 40; // giống ngày tháng
    if (/^\d{12,14}$/.test(t)) sc -= 40;                                      // giống mã EAN/UPC/GTIN
    if (ctx.models[t]) sc -= 80;                                              // trùng mã model
    for (i = 0; i < ctx.rules.length; i++) {
      if (ctx.rules[i].regex.test(t) || ctx.rules[i].regex.test(tok)) { sc += 100; break; }
    }
    if (ctx.known[squash(t)]) sc += 150;                                      // đã có trong danh sách SN biết trước
    return sc;
  }

  function scoredCandidates(s, ctx) {
    var seen = {}, out = [];
    s.split(/[\s|;,:=\/\x1D]+/).forEach(function (raw) {
      var t = trimPunct(raw);
      if (!isTokenLike(t)) return;
      var key = t.toUpperCase();
      if (seen[key]) return;
      seen[key] = true;
      out.push({ sn: t, score: scoreToken(t, ctx) });
    });
    out.sort(function (a, b) { return b.score - a.score; });
    return out;
  }

  // ===================== ĐỐI CHIẾU VỚI CHUỖI IN KÈM =====================
  /**
   * So SN quét được với chuỗi SN người dùng gõ từ nhãn in.
   * Cho phép người dùng chỉ gõ phần đuôi (>= 4 ký tự cuối).
   * @returns {{ok:boolean,status:string,message:string}}
   */
  function crossCheck(scanned, printed) {
    var a = squash(scanned), b = squash(printed);
    if (!b) return { ok: false, status: 'no_printed', message: 'Chưa nhập chuỗi SN in trên nhãn.' };
    if (!a) return { ok: false, status: 'no_scanned', message: 'Chưa có SN từ mã quét.' };

    if (String(scanned).trim().toUpperCase() === String(printed).trim().toUpperCase())
      return { ok: true, status: 'exact', message: 'Khớp hoàn toàn.' };
    if (a === b)
      return { ok: true, status: 'separator_diff', message: 'Khớp (khác dấu gạch hoặc khoảng trắng).' };
    if (b.length >= 4 && b.length < a.length && a.slice(-b.length) === b)
      return { ok: true, status: 'tail_match', message: 'Khớp ' + b.length + ' ký tự cuối.' };
    if (fold(a) === fold(b))
      return { ok: false, status: 'confusable', message: 'Gần giống nhưng khác ở các ký tự dễ nhầm (O/0, I/1, S/5, B/8, Z/2). Hãy đọc lại nhãn.' };
    if (a.length >= CONFIG.minLen && levenshtein(a, b) <= 2)
      return { ok: false, status: 'near', message: 'Lệch 1-2 ký tự so với nhãn in. Có thể gõ sai hoặc quét sai, hãy kiểm tra lại.' };
    return { ok: false, status: 'mismatch', message: 'SN quét được không khớp với chuỗi in trên nhãn.' };
  }

  // ===================== HÀM CHÍNH =====================
  /**
   * @param {string} raw      Nội dung thô từ máy quét hoặc camera
   * @param {Object} [options]
   *   printed     {string}    Chuỗi SN người dùng gõ từ nhãn in (cả chuỗi hoặc >=4 ký tự cuối)
   *   brandRules  {Array}     [{brand, regex}] thay cho CONFIG.brandRules
   *   modelCodes  {string[]}  Danh sách mã model để loại khỏi ứng viên SN
   *   knownSNs    {string[]}  SN đã biết trước (phiếu nhập, danh sách đóng gói)
   * @returns {Object} { sn, key, method, confidence, action, warnings, candidates, check, raw }
   */
  function parse(raw, options) {
    options = options || {};
    var ctx = {
      rules: options.brandRules || CONFIG.brandRules,
      models: toSet(options.modelCodes, function (x) { return String(x).toUpperCase(); }),
      known: toSet(options.knownSNs, squash)
    };
    var res = {
      raw: String(raw == null ? '' : raw), sn: null, key: '', method: null,
      confidence: 'none', action: 'reject', warnings: [], candidates: [], check: null
    };

    var s = clean(raw);
    if (!s) { res.warnings.push('Nội dung quét rỗng.'); return res; }

    var cands = scoredCandidates(s, ctx);
    res.candidates = cands.map(function (c) { return c.sn; });

    var hit = fromUrl(s) || fromJson(s) || fromGS1(s) || fromLabel(s) || fromSingle(s);
    var conf;

    if (hit) {
      conf = (hit.method === 'url_path') ? 'medium' : 'high';
      if (hit.warnings && hit.warnings.length) { res.warnings = res.warnings.concat(hit.warnings); conf = 'medium'; }
    } else if (cands.length) {
      var top = cands[0], second = cands[1];
      hit = { sn: top.sn, method: 'best_candidate' };
      if (top.score >= 100) conf = 'high';
      else if (!second || (top.score - second.score >= 25 && top.score >= 20)) conf = 'medium';
      else conf = 'low';
    } else {
      res.warnings.push('Không tìm thấy chuỗi nào giống SN trong mã quét.');
      return res;
    }

    res.sn = hit.sn.trim();
    res.method = hit.method;
    res.confidence = conf;

    // Kiểm tra hợp lý
    if (!isTokenLike(res.sn)) {
      res.confidence = 'low';
      res.warnings.push('SN không đúng dạng chữ + số, dài ' + CONFIG.minLen + '-' + CONFIG.maxLen + ' ký tự.');
    }
    if (ctx.models[res.sn.toUpperCase()]) {
      res.confidence = 'low';
      res.warnings.push('Chuỗi này trùng với mã model, có thể quét nhầm mã.');
    }

    // Đối chiếu với chuỗi in kèm
    if (options.printed) {
      var chk = crossCheck(res.sn, options.printed);
      if (!chk.ok) {
        // Cứu: nếu trong mã quét có chuỗi khác khớp với nhãn in thì dùng chuỗi đó
        var pool = res.candidates.slice();
        for (var i = 0; i < pool.length; i++) {
          if (pool[i].toUpperCase() === res.sn.toUpperCase()) continue;
          var c2 = crossCheck(pool[i], options.printed);
          if (c2.ok) {
            res.warnings.push('Đã chọn "' + pool[i] + '" vì khớp với chuỗi in kèm (thay cho "' + res.sn + '").');
            res.sn = pool[i];
            res.method = res.method + '+printed';
            chk = c2;
            break;
          }
        }
      }
      res.check = chk;
      if (chk.ok) res.confidence = 'verified';
    }

    res.key = squash(res.sn);

    // Quyết định hành động cho giao diện
    if (res.check && !res.check.ok) res.action = 'conflict';
    else if (res.confidence === 'high' || res.confidence === 'verified') res.action = res.warnings.length && res.confidence !== 'verified' ? 'ask_printed' : 'accept';
    else res.action = 'ask_printed';

    return res;
  }

  // Tìm SN trùng trong danh sách đã có (so theo khóa đã bỏ dấu gạch và khoảng trắng)
  function findDuplicate(sn, existing) {
    var k = squash(sn), kf = fold(sn), near = -1;
    for (var i = 0; i < existing.length; i++) {
      var e = squash(existing[i]);
      if (e === k) return { index: i, type: 'exact', value: existing[i] };
      if (near < 0 && fold(existing[i]) === kf) near = i;
    }
    return near >= 0 ? { index: near, type: 'confusable', value: existing[near] } : null;
  }

  return {
    version: '1.0.0',
    CONFIG: CONFIG,
    parse: parse,
    crossCheck: crossCheck,
    findDuplicate: findDuplicate,
    makeKey: squash,
    fold: fold
  };
});
