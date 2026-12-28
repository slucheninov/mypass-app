// Phone numbers split over a dialling-code control and a national number field.
//
// The dial control gets the option that stands for the number's code when exactly one does, by its
// text, value or data attributes ("+49", "49", "DE", "Germany (+49)"). Codes that several countries
// share (+1, +7) are told apart by the entry's country. Without a single match it stays as it is.
var mypassPhoneField = (() => {
  const formDetection = () => typeof require === 'function' ? require('./form-detection.js') : mypassFormDetection;

  // Calling codes with their countries, the main one first.
  const COUNTRIES = Object.fromEntries(('1:US,CA 7:RU,KZ 20:EG 27:ZA 30:GR 31:NL 32:BE 33:FR 34:ES 36:HU 39:IT,VA 40:RO 41:CH 43:AT '
    + '44:GB,GG,JE,IM 45:DK 46:SE 47:NO,SJ 48:PL 49:DE 51:PE 52:MX 53:CU 54:AR 55:BR 56:CL 57:CO 58:VE 60:MY 61:AU,CX,CC 62:ID 63:PH '
    + '64:NZ 65:SG 66:TH 81:JP 82:KR 84:VN 86:CN 90:TR 91:IN 92:PK 93:AF 94:LK 95:MM 98:IR 211:SS 212:MA,EH 213:DZ 216:TN 218:LY '
    + '220:GM 221:SN 222:MR 223:ML 224:GN 225:CI 226:BF 227:NE 228:TG 229:BJ 230:MU 231:LR 232:SL 233:GH 234:NG 235:TD 236:CF 237:CM '
    + '238:CV 239:ST 240:GQ 241:GA 242:CG 243:CD 244:AO 245:GW 246:IO 248:SC 249:SD 250:RW 251:ET 252:SO 253:DJ 254:KE 255:TZ 256:UG '
    + '257:BI 258:MZ 260:ZM 261:MG 262:RE,YT 263:ZW 264:NA 265:MW 266:LS 267:BW 268:SZ 269:KM 290:SH 291:ER 297:AW 298:FO 299:GL '
    + '350:GI 351:PT 352:LU 353:IE 354:IS 355:AL 356:MT 357:CY 358:FI,AX 359:BG 370:LT 371:LV 372:EE 373:MD 374:AM 375:BY 376:AD '
    + '377:MC 378:SM 380:UA 381:RS 382:ME 383:XK 385:HR 386:SI 387:BA 389:MK 420:CZ 421:SK 423:LI 500:FK 501:BZ 502:GT 503:SV 504:HN '
    + '505:NI 506:CR 507:PA 508:PM 509:HT 590:GP,BL,MF 591:BO 592:GY 593:EC 594:GF 595:PY 596:MQ 597:SR 598:UY 599:CW,BQ 670:TL '
    + '672:NF 673:BN 674:NR 675:PG 676:TO 677:SB 678:VU 679:FJ 680:PW 681:WF 682:CK 683:NU 685:WS 686:KI 687:NC 688:TV 689:PF 690:TK '
    + '691:FM 692:MH 850:KP 852:HK 853:MO 855:KH 856:LA 880:BD 886:TW 960:MV 961:LB 962:JO 963:SY 964:IQ 965:KW 966:SA 967:YE 968:OM '
    + '970:PS 971:AE 972:IL 973:BH 974:QA 975:BT 976:MN 977:NP 992:TJ 993:TM 994:AZ 995:GE 996:KG 998:UZ '
    + '1242:BS 1246:BB 1264:AI 1268:AG 1284:VG 1340:VI 1345:KY 1441:BM 1473:GD 1649:TC 1658:JM 1664:MS 1670:MP 1671:GU 1684:AS '
    + '1721:SX 1758:LC 1767:DM 1784:VC 1787:PR 1809:DO 1829:DO 1849:DO 1868:TT 1869:KN 1876:JM 1939:PR')
    .split(' ').map((entry) => {
      const [code, countries] = entry.split(':');
      return [code, countries.split(',')];
    }));
  // Large countries share these: without the entry's country there is no main one to assume.
  const SHARED = new Set(['1', '7']);
  // Numbers whose leading zero is part of the number, not a trunk prefix.
  const KEEPS_ZERO = new Set(['39', '378', '225', '229', '241', '242']);
  const ALIASES = {
    US: ['usa', 'united states of america', 'vereinigte staaten von amerika', '\u0441\u0448\u0430'],
    GB: ['uk', 'great britain', 'großbritannien', '\u0432\u0435\u043b\u0438\u043a\u0430 \u0431\u0440\u0438\u0442\u0430\u043d\u0456\u044f', '\u0432\u0435\u043b\u0438\u043a\u043e\u0431\u0440\u0438\u0442\u0430\u043d\u0438\u044f'],
    CZ: ['czech republic', 'tschechische republik'], NL: ['holland'], RU: ['russian federation'], KR: ['korea', 'republic of korea'],
  };
  const OPTION_DATA = ['data-dial-code', 'data-dialcode', 'data-calling-code', 'data-phone-code', 'data-prefix', 'data-code',
    'data-country-code', 'data-country', 'data-iso', 'data-iso2'];
  const DIAL_HINT = /(?:^| )(?:dial(?:l?ing)?(?: country)? ?code|(?:country )?calling code|(?:tele)?phone country code|(?:phone|tel|mobile) (?:prefix|country)|ländervorwahl|landesvorwahl|internationale vorwahl|\u0442\u0435\u043b\u0435\u0444\u043e\u043d\u043d\u0438\u0439 \u043a\u043e\u0434 \u043a\u0440\u0430\u0457\u043d\u0438|\u0442\u0435\u043b\u0435\u0444\u043e\u043d\u043d\u044b\u0439 \u043a\u043e\u0434 \u0441\u0442\u0440\u0430\u043d\u044b)(?= |$)/;

  // A menu labelled only "Country code" or "Phone code" is one when its options are bare codes.
  const CODE_MENU_HINT = /(?:^| )(?:country code|phone code|l\u00e4ndercode|vorwahl|\u043a\u043e\u0434 \u043a\u0440\u0430\u0457\u043d\u0438|\u043a\u043e\u0434 \u0441\u0442\u0440\u0430\u043d\u044b)(?= |$)/;

  function digitsOf(text) {
    return String(text || '').replace(/\D/g, '');
  }

  function plain(text) {
    return String(text || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  }

  // A code printed with a plus: "+49", "+1 684", "+1-242". '' when there is none.
  function plusCode(text) {
    const match = /[+\uff0b]\s?(\d{1,4})(?:[ -](\d{3})(?!\d))?(?!\d)/.exec(String(text || ''));
    if (!match) return '';
    return match[2] && Object.hasOwn(COUNTRIES, match[1] + match[2]) ? match[1] + match[2] : match[1];
  }

  function enabledOptions(node) {
    return Array.from(node.options || []).filter((option) => !option.disabled && !option.parentElement?.disabled
      && String(option.value || '').trim() !== '');
  }

  function optionTexts(option) {
    return [option.textContent, option.value, ...OPTION_DATA.map((name) => option.getAttribute?.(name))].filter(Boolean);
  }

  function optionCode(option) {
    return optionTexts(option).map(plusCode).find(Boolean) || '';
  }

  function tokenOf(node) {
    const tokens = String(node.getAttribute('autocomplete') || '').trim().toLowerCase().split(/\s+/);
    return tokens[tokens.length - 1];
  }

  // Whether a control holds a dialling code: its token, its name or label, or a menu of "+N" options.
  function isDialControl(node) {
    if (!['SELECT', 'INPUT'].includes(node.tagName)) return false;
    const token = tokenOf(node);
    if (token === 'tel-country-code') return true;
    if (token && !['on', 'off'].includes(token)) return false;
    const hints = formDetection().controlHints(node);
    if (hints.some((hint) => DIAL_HINT.test(hint))) return true;
    if (node.tagName !== 'SELECT') return false;
    const options = enabledOptions(node);
    if (options.length && hints.some((hint) => CODE_MENU_HINT.test(hint))
      && options.every((option) => /^\s*(?:00)?\d{1,4}\s*$/.test(option.textContent))) return true;
    return options.length > 0 && options.filter(optionCode).length * 2 > options.length;
  }

  // The national digits after a code, without a "(0)" or a trunk zero.
  function withoutTrunk(rest, code) {
    const trimmed = rest.replace(/^[\s().-]*?(\d|\(\d)/, '$1').trim();
    if (KEEPS_ZERO.has(code)) return trimmed;
    return trimmed.replace(/^\(0\)\s*/, '').replace(/^(\(?)0[\s/.-]*(?=[\d(])/, '$1').trim();
  }

  // The text after the first `count` digits of `text`.
  function afterDigits(text, count) {
    let seen = 0;
    let index = 0;
    while (index < text.length && seen < count) {
      if (/\d/.test(text[index])) seen += 1;
      index += 1;
    }
    return text.slice(index);
  }

  function isInternational(raw) {
    return /^\s*(?:[+\uff0b]|00)\s*\d/.test(raw);
  }

  function codeOfCountry(country) {
    return Object.keys(COUNTRIES).find((code) => COUNTRIES[code].includes(country)) || '';
  }

  function generalCode(code) {
    return code.length === 4 && code.startsWith('1') ? '1' : code;
  }

  function compatibleCode(phone, shown) {
    return shown === phone.code || shown === generalCode(phone.code);
  }

  // `{ code, country, digits, national }` of a stored number, or null when its code is unknown.
  // `national` takes the code a control really shows, so "+1 242" and "+1" both work.
  function parse(raw, address) {
    const text = String(raw || '').trim();
    const entryCountry = String(address?.countryCode || '').trim().toUpperCase();
    if (isInternational(text)) {
      const body = text.replace(/^\s*(?:[+\uff0b]|00)\s*/, '');
      const digits = digitsOf(body);
      const code = [4, 3, 2, 1].map((length) => digits.slice(0, length)).find((prefix) => Object.hasOwn(COUNTRIES, prefix));
      if (!code) return null;
      const countries = COUNTRIES[code];
      const country = countries.includes(entryCountry) ? entryCountry : SHARED.has(code) ? '' : countries[0];
      return { code, country, digits, national: (shown) => withoutTrunk(afterDigits(body, shown.length), shown) };
    }
    const code = codeOfCountry(entryCountry);
    if (!code || !digitsOf(text)) return null;
    // A number stored the national way: "030 ...", "8 912 ..." or "1 202 ...".
    const general = generalCode(code);
    const local = digitsOf(text);
    const trunk = { 1: '1', 7: '8' }[general];
    const national = trunk && local.length === 11 && local[0] === trunk ? afterDigits(text, 1).trim() : text;
    if (general === '1') {
      const nationalDigits = digitsOf(national);
      if (nationalDigits.length === 10) {
        const areaCode = '1' + nationalDigits.slice(0, 3);
        const areaCountries = COUNTRIES[areaCode];
        if (areaCountries) {
          const country = areaCountries.includes(entryCountry) ? entryCountry : areaCountries[0];
          return { code: areaCode, country, digits: '1' + nationalDigits,
            national: (shown) => shown === '1' ? national : withoutTrunk(afterDigits(national, 3), areaCode) };
        }
        return { code: '1', country: code === '1' ? entryCountry : '', digits: '1' + nationalDigits, national: () => national };
      }
      if (general !== code) {
        const prefixes = Object.keys(COUNTRIES).filter((prefix) => COUNTRIES[prefix].includes(entryCountry));
        if (nationalDigits.length !== 7 || prefixes.length !== 1) return null;
        return { code, country: entryCountry, digits: code + nationalDigits,
          national: (shown) => shown === code ? national : code.slice(1) + ' ' + national };
      }
    }
    const normalized = withoutTrunk(national, code);
    return { code, country: entryCountry, digits: code + digitsOf(normalized), national: () => normalized };
  }

  const nameCache = new Map();
  function countryNames(country) {
    if (!nameCache.has(country)) {
      const names = new Set(ALIASES[country] || []);
      for (const locale of ['en', 'de', 'uk', 'ru']) {
        try {
          names.add(plain(new Intl.DisplayNames([locale], { type: 'region' }).of(country)));
        } catch {
          // A runtime without that locale: the code and the entry's own name still match.
        }
      }
      nameCache.set(country, names);
    }
    return nameCache.get(country);
  }

  function countryOptions(options, country, countryName) {
    if (!country) return [];
    const names = new Set([...countryNames(country), plain(countryName)].filter(Boolean));
    const texts = (option) => optionTexts(option).map((text) => plain(text).replace(/(?:^| )\d+(?= |$)/g, ' ').replace(/ +/g, ' ').trim());
    const iso = country.toLowerCase();
    const exact = options.filter((option) => texts(option).some((text) => text === iso || names.has(text)));
    if (exact.length) return exact;
    return options.filter((option) => texts(option).some((text) => text.split(' ')[0] === iso
      || Array.from(names).some((name) => (' ' + text + ' ').includes(' ' + name + ' '))));
  }

  // The value that makes the dial control show the number's code, or null.
  function dialValue(node, raw, address) {
    const phone = parse(raw, address);
    if (!phone) return null;
    if (node.tagName !== 'SELECT') {
      const limit = Number(node.getAttribute('maxlength')) || Infinity;
      const value = node.type === 'number' || limit < phone.code.length + 1 ? phone.code : '+' + phone.code;
      return value.length <= limit ? value : null;
    }
    const options = enabledOptions(node);
    const entryName = phone.country && phone.country === String(address?.countryCode || '').trim().toUpperCase() ? address.countryName : '';
    const byCountry = (from) => countryOptions(from, phone.country, entryName);
    let matches = [];
    if (options.some(optionCode)) {
      const codes = options.map(optionCode);
      const longest = codes.filter((code) => compatibleCode(phone, code))
        .reduce((best, code) => (code.length > best.length ? code : best), '');
      matches = longest ? options.filter((_, index) => codes[index] === longest) : [];
      if (matches.length > 1) matches = byCountry(matches);
      else if (matches.length === 1 && phone.country) {
        const otherCountries = (COUNTRIES[longest] || []).filter((country) => country !== phone.country);
        if (!byCountry(matches).length && otherCountries.some((country) => countryOptions(matches, country, '').length)) {
          matches = [];
        }
      }
    } else {
      // Bare numbers may be row ids: a named country is the better evidence.
      matches = byCountry(options);
      if (!matches.length) {
        matches = options.filter((option) => optionTexts(option).some((text) => /^(?:00)?\d{1,4}$/.test(text.trim())
          && compatibleCode(phone, text.trim().replace(/^00/, ''))));
      }
    }
    if (matches.length !== 1) return null;
    return options.filter((option) => option.value === matches[0].value).length === 1 ? matches[0].value : null;
  }

  // What the dial control shows now: a code, '' when it is empty, or null when it cannot be read.
  function shownCode(node, raw, address) {
    if (node.tagName !== 'SELECT') return digitsOf(node.value).replace(/^00/, '');
    const option = Array.from(node.options || []).find((candidate) => candidate.selected);
    if (!option || option.disabled || !String(option.value || '').trim()) return '';
    const code = optionCode(option);
    if (code) return code;
    if (option.value !== dialValue(node, raw, address)) return null;
    const displayedDigits = String(option.textContent || '').trim().replace(/^00/, '');
    return /^\d{1,4}$/.test(displayedDigits) ? displayedDigits : parse(raw, address).code;
  }

  // The value of the number field beside `dial`: the national part when the control shows the
  // number's own code or still waits for one. A conflicting selection leaves the number empty.
  function numberValue(dial, raw, address) {
    const phone = parse(raw, address);
    if (!phone) return raw;
    const shown = shownCode(dial, raw, address);
    if (shown === null || (shown && !compatibleCode(phone, shown))) return null;
    return phone.national(shown || phone.code) || raw;
  }

  // A dial control belongs to the nearest adjoining phone in the DOM. A shared
  // wrapper resolves "number, code" pairs. At equal distance, prefer "code, number".
  function dialFor(node, fields) {
    const parts = fields.filter((field) => field.dial || field.phone);
    const index = parts.findIndex((field) => field.node === node);
    if (index < 0) return null;
    const distance = (one, other) => {
      const ancestors = new Map();
      for (let parent = one.parentElement, depth = 1; parent; parent = parent.parentElement, depth += 1) {
        ancestors.set(parent, depth);
      }
      for (let parent = other?.parentElement, depth = 1; parent; parent = parent.parentElement, depth += 1) {
        if (ancestors.has(parent)) return depth + ancestors.get(parent);
      }
      return Infinity;
    };
    const previous = parts[index - 1];
    const next = parts[index + 1];
    const previousDistance = previous?.dial ? distance(previous.node, node) : Infinity;
    const nextDistance = next?.dial ? distance(next.node, node) : Infinity;
    const canUsePrevious = previousDistance !== Infinity
      && previousDistance <= distance(previous.node, parts[index - 2]?.phone ? parts[index - 2].node : null);
    const canUseNext = nextDistance !== Infinity
      && nextDistance < distance(next.node, parts[index + 2]?.phone ? parts[index + 2].node : null);
    if (canUseNext && (!canUsePrevious || nextDistance < previousDistance)) return next.node;
    return canUsePrevious ? previous.node : null;
  }

  return { isDialControl, dialFor, parse, dialValue, shownCode, numberValue };
})();

if (typeof module !== 'undefined') module.exports = mypassPhoneField;
