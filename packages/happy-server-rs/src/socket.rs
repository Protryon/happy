//! Socket.IO v5 packets as socket.io-parser 4.2 reads and writes them, quirks
//! included: whitespace counts as a type digit and as an ack-id digit, and
//! payloads are checked with `isPayloadValid`.
//!
//! A Node `Buffer` inside a JSON value is carried as a one-key object
//! `{"\u0000buffer:<per-process nonce>": "<base64>"}`; [`encode_out`] turns those
//! into binary attachments and [`write_json`] into what `JSON.stringify`
//! writes. The key never leaves the process, so clients cannot forge one.

use crate::js;
use crate::util::{b64_encode, node_b64_decode};
use serde_json::{json, Map, Value};

pub const CONNECT: u8 = 0;
pub const DISCONNECT: u8 = 1;
pub const EVENT: u8 = 2;
pub const ACK: u8 = 3;
pub const CONNECT_ERROR: u8 = 4;
pub const BINARY_EVENT: u8 = 5;
pub const BINARY_ACK: u8 = 6;

const RESERVED_EVENTS: [&str; 6] = ["connect", "connect_error", "disconnect", "disconnecting", "newListener", "removeListener"];

static BUF_KEY: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    use rand::RngCore;
    let mut n = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut n);
    format!("\u{0}buffer:{}", n.iter().map(|b| format!("{:02x}", b)).collect::<String>())
});

#[derive(Debug, Clone)]
pub struct Packet {
    pub ty: u8,
    pub nsp: String,
    /// `Number(...)` of the id digits; may be NaN or fractional for odd input.
    pub id: Option<f64>,
    pub data: Option<Value>,
    pub attachments: f64,
}

pub fn buffer_value(bytes: &[u8]) -> Value {
    let mut m = Map::new();
    m.insert(BUF_KEY.clone(), Value::String(b64_encode(bytes)));
    Value::Object(m)
}

pub fn as_buffer(v: &Value) -> Option<Vec<u8>> {
    match v {
        Value::Object(m) => as_buffer_map(m),
        _ => None,
    }
}

pub fn has_binary(v: &Value) -> bool {
    match v {
        Value::Array(a) => a.iter().any(has_binary),
        Value::Object(m) => as_buffer(v).is_some() || m.values().any(has_binary),
        _ => false,
    }
}

/// `JSON.stringify` of the value as Prisma stores it in a Json column (Buffers
/// become base64 strings), written without building that copy.
pub fn write_json(out: &mut String, v: &Value) {
    match v {
        Value::Array(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_json(out, x);
            }
            out.push(']');
        }
        Value::Object(m) => match as_buffer(v) {
            Some(b) => js::write_string(out, &b64_encode(&b)),
            None => {
                out.push('{');
                for (i, (k, x)) in m.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    js::write_string(out, k);
                    out.push(':');
                    write_json(out, x);
                }
                out.push('}');
            }
        },
        _ => js::write_value(out, v),
    }
}

/// A socket message's `{"t":"encrypted","c":message}` as Prisma reads it back from
/// the jsonb column (what the TS `message` handler broadcasts, QUIRKS 16), built
/// from the value instead of a `RETURNING`: `c` before `t`, and see [`jsonb_value`].
pub fn stored_content(message: Value) -> Value {
    let mut m = Map::new();
    m.insert("c".into(), jsonb_value(message));
    m.insert("t".into(), Value::String("encrypted".into()));
    Value::Object(m)
}

/// `JSON.parse` of the jsonb text Postgres renders for `JSON.stringify(v)` as Prisma
/// stores it: Buffers are base64 strings, object keys go in jsonb order (shorter
/// UTF-8 first, then bytewise) and then JS property order (array-index keys
/// first), numbers `JSON.stringify` writes as `null` are null. Other numbers
/// survive the decimal round trip unchanged.
pub fn jsonb_value(v: Value) -> Value {
    match v {
        Value::Array(a) => Value::Array(a.into_iter().map(jsonb_value).collect()),
        Value::Object(m) => {
            if let Some(b) = as_buffer_map(&m) {
                return Value::String(b64_encode(&b));
            }
            let mut entries: Vec<(String, Value)> = m.into_iter().map(|(k, x)| (k, jsonb_value(x))).collect();
            entries.sort_by(|(a, _), (b, _)| a.len().cmp(&b.len()).then_with(|| a.as_bytes().cmp(b.as_bytes())));
            let mut out: Map<String, Value> = entries.into_iter().collect();
            js::js_order(&mut out);
            Value::Object(out)
        }
        Value::Number(n) if js::number_f64(&n).is_infinite() => Value::Null,
        other => other,
    }
}

fn as_buffer_map(m: &Map<String, Value>) -> Option<Vec<u8>> {
    if m.len() != 1 {
        return None;
    }
    match m.get(BUF_KEY.as_str()) {
        Some(Value::String(s)) => Some(node_b64_decode(s)),
        _ => None,
    }
}

fn deconstruct(v: &Value, bufs: &mut Vec<Vec<u8>>) -> Value {
    if let Some(b) = as_buffer(v) {
        let n = bufs.len();
        bufs.push(b);
        return json!({"_placeholder": true, "num": n});
    }
    match v {
        Value::Array(a) => Value::Array(a.iter().map(|x| deconstruct(x, bufs)).collect()),
        Value::Object(m) => Value::Object(m.iter().map(|(k, x)| (k.clone(), deconstruct(x, bufs))).collect()),
        _ => v.clone(),
    }
}

/// `String(id)` for an ack id.
pub fn id_string(id: f64) -> String {
    if id.is_nan() {
        "NaN".into()
    } else if id.is_infinite() {
        if id > 0.0 { "Infinity".into() } else { "-Infinity".into() }
    } else {
        js::format_number(id)
    }
}

/// `Encoder.encode`: the text packet plus binary attachments (tests compare
/// against it; the server sends [`encode_out`]).
#[cfg(test)]
pub fn encode(ty: u8, nsp: &str, id: Option<f64>, data: Option<&Value>) -> (String, Vec<Vec<u8>>) {
    let mut s = String::new();
    let bufs = encode_into(&mut s, ty, nsp, id, data);
    (s, bufs)
}

/// `Encoder.encode` as the engine.io message that carries it, ready to share.
pub fn encode_out(ty: u8, nsp: &str, id: Option<f64>, data: Option<&Value>) -> crate::engine::Out {
    let mut s = String::from("4");
    let bufs = encode_into(&mut s, ty, nsp, id, data);
    crate::engine::Out::new(s, bufs)
}

/// Appends the packet text to `s`; returns the binary attachments.
fn encode_into(s: &mut String, ty: u8, nsp: &str, id: Option<f64>, data: Option<&Value>) -> Vec<Vec<u8>> {
    let mut ty = ty;
    let mut bufs = Vec::new();
    let mut owned = None;
    if (ty == EVENT || ty == ACK) && data.map(has_binary).unwrap_or(false) {
        ty = if ty == EVENT { BINARY_EVENT } else { BINARY_ACK };
        owned = Some(deconstruct(data.unwrap(), &mut bufs));
    }
    let data = owned.as_ref().or(data);
    s.push((b'0' + ty) as char);
    if ty == BINARY_EVENT || ty == BINARY_ACK {
        s.push_str(&bufs.len().to_string());
        s.push('-');
    }
    if !nsp.is_empty() && nsp != "/" {
        s.push_str(nsp);
        s.push(',');
    }
    if let Some(id) = id {
        s.push_str(&id_string(id));
    }
    if let Some(d) = data {
        if !d.is_null() {
            js::write_value(s, d);
        }
    }
    bufs
}

/// `2["event",payload]` on the default namespace, as an engine.io message.
/// Without buffers it is written straight from `payload`, with no copy of it.
pub fn encode_event(event: &str, payload: &Value) -> crate::engine::Out {
    if has_binary(payload) {
        return encode_out(EVENT, "/", None, Some(&Value::Array(vec![Value::String(event.to_string()), payload.clone()])));
    }
    let mut s = String::from("42[");
    js::write_string(&mut s, event);
    s.push(',');
    js::write_value(&mut s, payload);
    s.push(']');
    crate::engine::Out::new(s, Vec::new())
}

/// `Number(c) == c` for a one-character string: digits and JS whitespace.
fn id_char(c: char) -> bool {
    c.is_ascii_digit() || js::is_js_whitespace(c)
}

fn is_object(v: &Value) -> bool {
    matches!(v, Value::Object(_))
}

fn payload_valid(ty: u8, p: &Value) -> bool {
    match ty {
        CONNECT => is_object(p),
        DISCONNECT => false,
        CONNECT_ERROR => matches!(p, Value::String(_)) || is_object(p),
        EVENT | BINARY_EVENT => match p {
            Value::Array(a) => match a.first() {
                Some(Value::Number(_)) => true,
                Some(Value::String(s)) => !RESERVED_EVENTS.contains(&s.as_str()),
                _ => false,
            },
            _ => false,
        },
        ACK | BINARY_ACK => matches!(p, Value::Array(_)),
        _ => false,
    }
}

/// `Decoder.decodeString`. Positions are byte offsets that always sit on a char
/// boundary: the delimiters are ASCII, and a step moves past one whole char (an
/// id digit may be any JS whitespace).
pub fn decode_string(s: &str) -> Result<Packet, String> {
    let len = s.len();
    let at = |i: usize| -> Option<char> { s.get(i..).and_then(|r| r.chars().next()) };
    // The position of the char after the one at `i` (`i + 1` in the JS).
    let step = |i: usize| -> usize { i + at(i).map_or(1, char::len_utf8) };
    let ty = match at(0) {
        None => 0.0,
        Some(ch) => js::number_from_str(ch.encode_utf8(&mut [0; 4])),
    };
    if !(ty >= 0.0 && ty <= 6.0 && ty.fract() == 0.0) {
        return Err(format!("unknown packet type {}", id_string(ty)));
    }
    let ty = ty as u8;
    let mut p = Packet { ty, nsp: "/".into(), id: None, data: None, attachments: 0.0 };
    let mut i = 0usize;
    if ty == BINARY_EVENT || ty == BINARY_ACK {
        let start = step(i);
        loop {
            i = step(i);
            if at(i) == Some('-') || i >= len {
                break;
            }
        }
        let n = js::number_from_str(s.get(start.min(len)..i.min(len)).unwrap_or(""));
        if n.is_nan() || at(i) != Some('-') {
            return Err("Illegal attachments".into());
        }
        p.attachments = n;
    }
    if at(step(i)) == Some('/') {
        let start = step(i);
        loop {
            i = step(i);
            if at(i) == Some(',') || i >= len {
                break;
            }
        }
        p.nsp = s[start..i.min(len)].to_string();
    }
    if let Some(next) = at(step(i)) {
        if id_char(next) {
            let start = step(i);
            loop {
                let prev = i;
                i = step(i);
                match at(i) {
                    Some(ch) if !id_char(ch) => {
                        i = prev;
                        break;
                    }
                    _ => {}
                }
                if i >= len {
                    break;
                }
            }
            p.id = Some(js::number_from_str(&s[start..step(i).min(len)]));
        }
    }
    i = step(i);
    if i < len {
        match js::parse(&s[i..]) {
            Ok(v) if payload_valid(ty, &v) => p.data = Some(v),
            _ => return Err("invalid payload".into()),
        }
    }
    Ok(p)
}

/// `_reconstructPacket`: placeholders become the attached buffers. Each buffer is
/// used once, as the encoder writes them: JS shares one buffer between
/// placeholders, but here every use is a copy.
pub fn reconstruct(v: Value, bufs: &[Vec<u8>]) -> Result<Value, String> {
    reconstruct_with(v, bufs, &mut vec![false; bufs.len()])
}

fn reconstruct_with(v: Value, bufs: &[Vec<u8>], used: &mut [bool]) -> Result<Value, String> {
    match v {
        Value::Object(m) if m.get("_placeholder") == Some(&Value::Bool(true)) => match m.get("num").and_then(js::as_f64) {
            Some(n) if n >= 0.0 && n < bufs.len() as f64 => {
                if n.fract() == 0.0 {
                    if std::mem::replace(&mut used[n as usize], true) {
                        return Err("illegal attachments".into());
                    }
                    Ok(buffer_value(&bufs[n as usize]))
                } else {
                    Ok(Value::Null) // `buffers[0.5]` is undefined
                }
            }
            _ => Err("illegal attachments".into()),
        },
        Value::Array(a) => Ok(Value::Array(a.into_iter().map(|x| reconstruct_with(x, bufs, used)).collect::<Result<_, _>>()?)),
        Value::Object(m) => {
            let mut out = Map::new();
            for (k, x) in m {
                out.insert(k, reconstruct_with(x, bufs, used)?);
            }
            Ok(Value::Object(out))
        }
        other => Ok(other),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_like_socket_io_parser() {
        let p = decode_string(r#"2["a",1]"#).unwrap();
        assert_eq!((p.ty, p.nsp.as_str(), p.id), (2, "/", None));
        let p = decode_string(r#"212["a"]"#).unwrap();
        assert_eq!(p.id, Some(12.0));
        let p = decode_string(r#"2/x,3["a"]"#).unwrap();
        assert_eq!((p.nsp.as_str(), p.id), ("/x", Some(3.0)));
        let p = decode_string("0").unwrap();
        assert_eq!((p.ty, p.data.is_none()), (0, true));
        assert_eq!(decode_string("").unwrap().ty, 0);
        assert_eq!(decode_string(" ").unwrap().ty, 0);
        let p = decode_string(r#"21 2["a"]"#).unwrap();
        assert!(p.id.unwrap().is_nan());
        let p = decode_string(r#"51-["a",{"_placeholder":true,"num":0}]"#).unwrap();
        assert_eq!((p.ty, p.attachments), (5, 1.0));
        assert_eq!(decode_string(r#"5-["a"]"#).unwrap().attachments, 0.0);
        assert!(decode_string(r#"5x-["a"]"#).is_err());
        assert!(decode_string(r#"2["connect"]"#).is_err());
        assert!(decode_string(r#"2[]"#).is_err());
        assert!(decode_string(r#"1{}"#).is_err());
        assert!(decode_string(r#"0[]"#).is_err());
        assert!(decode_string(r#"2{"#).is_err());
        assert!(decode_string("7").is_err());
        assert!(decode_string("x").is_err());
        let p = decode_string(r#"3"#).unwrap();
        assert_eq!((p.ty, p.id), (3, None));
        let p = decode_string(r#"2/x"#).unwrap();
        assert_eq!(p.nsp, "/x");
        // Non-ASCII: JS whitespace is an id digit (`Number("\u00a0")` is 0), and
        // multi-byte chars in the namespace and the payload.
        let p = decode_string("2\u{a0}7[\"é\",\"😀\"]").unwrap();
        assert_eq!((p.id, p.data), (Some(7.0), Some(json!(["é", "😀"]))));
        let p = decode_string("\u{2028}").unwrap();
        assert_eq!((p.ty, p.data.is_none()), (0, true));
        let p = decode_string("2/né,9[\"a\"]").unwrap();
        assert_eq!((p.nsp.as_str(), p.id), ("/né", Some(9.0)));
        let p = decode_string("2/né😀").unwrap();
        assert_eq!((p.nsp.as_str(), p.id, p.data.is_none()), ("/né😀", None, true));
        let p = decode_string("512-/x,34[\"a\"]").unwrap();
        assert_eq!((p.ty, p.attachments, p.nsp.as_str(), p.id), (5, 12.0, "/x", Some(34.0)));
        assert!(decode_string("5é-[\"a\"]").is_err());
        assert!(decode_string("51").is_err());
        let p = decode_string("299").unwrap();
        assert_eq!((p.id, p.data.is_none()), (Some(99.0), true));
        let p = decode_string("2 ").unwrap();
        assert_eq!(p.id, Some(0.0));
    }


    /// Every packet of up to five chars over an alphabet of delimiters, digits, JS
    /// whitespace and multi-byte chars decodes as the char-indexed decoder did.
    #[test]
    fn decode_matches_reference() {
        let alphabet = ["0", "2", "3", "5", "6", "-", "/", ",", " ", "\u{a0}", "\u{2028}", "é", "😀", "[\"a\"]", "{}", "x", "1"];
        let mut last = vec![String::new()];
        let mut n = 0;
        for _ in 0..5 {
            last = last.iter().flat_map(|p| alphabet.iter().map(move |c| format!("{}{}", p, c))).collect();
            for s in &last {
                let (a, b) = (decode_string(s), decode_string_reference(s));
                let show = |r: &Result<Packet, String>| match r {
                    Ok(p) => format!("{} {} {:?} {:?} {}", p.ty, p.nsp, p.id.map(|x| if x.is_nan() { "NaN".to_string() } else { x.to_string() }), p.data, p.attachments),
                    Err(e) => e.clone(),
                };
                assert_eq!(show(&a), show(&b), "{:?}", s);
                n += 1;
            }
        }
        assert!(n > 1_000_000);
    }

    /// The decoder before byte indexing (over `Vec<char>`), as a reference.
    fn decode_string_reference(s: &str) -> Result<Packet, String> {
        let c: Vec<char> = s.chars().collect();
        let len = c.len();
        let at = |i: usize| -> Option<char> { c.get(i).copied() };
        let ty = match at(0) {
            None => 0.0,
            Some(ch) => js::number_from_str(&ch.to_string()),
        };
        if !(ty >= 0.0 && ty <= 6.0 && ty.fract() == 0.0) {
            return Err(format!("unknown packet type {}", id_string(ty)));
        }
        let ty = ty as u8;
        let mut p = Packet { ty, nsp: "/".into(), id: None, data: None, attachments: 0.0 };
        let mut i = 0usize;
        if ty == BINARY_EVENT || ty == BINARY_ACK {
            let start = i + 1;
            loop {
                i += 1;
                if at(i) == Some('-') || i == len {
                    break;
                }
            }
            let buf: String = c[start.min(len)..i.min(len)].iter().collect();
            let n = js::number_from_str(&buf);
            if n.is_nan() || at(i) != Some('-') {
                return Err("Illegal attachments".into());
            }
            p.attachments = n;
        }
        if at(i + 1) == Some('/') {
            let start = i + 1;
            loop {
                i += 1;
                if at(i) == Some(',') || i == len {
                    break;
                }
            }
            p.nsp = c[start..i.min(len)].iter().collect();
        }
        if let Some(next) = at(i + 1) {
            if id_char(next) {
                let start = i + 1;
                loop {
                    i += 1;
                    match at(i) {
                        Some(ch) if !id_char(ch) => {
                            i -= 1;
                            break;
                        }
                        _ => {}
                    }
                    if i == len {
                        break;
                    }
                }
                let digits: String = c[start..(i + 1).min(len)].iter().collect();
                p.id = Some(js::number_from_str(&digits));
            }
        }
        i += 1;
        if i < len {
            let rest: String = c[i..].iter().collect();
            match js::parse(&rest) {
                Ok(v) if payload_valid(ty, &v) => p.data = Some(v),
                _ => return Err("invalid payload".into()),
            }
        }
        Ok(p)
    }

    /// The jsonb read-back: keys by UTF-8 length, then bytes, then array-index keys
    /// first (Postgres 17 renders the source below as
    /// `{"": 7, "2": 5, "B": 6, "b": 3, "m": 0, "n": 100, "x": 1.0000000000000000001,
    /// "10": 4, "aa": [{"y": 2, "zz": 1}], "ab": 2, "zz": 1.50, "é": 1, "ü": 8, "€": 9}`).
    #[test]
    fn stored_content_like_jsonb() {
        let src = r#"{"é":1,"ab":2,"b":3,"10":4,"2":5,"aa":[{"zz":1,"y":2}],"B":6,"":7,"ü":8,"€":9,"zz":1.50,"n":1e2,"m":-0,"x":1.0000000000000000001}"#;
        let got = js::stringify(&stored_content(js::parse(src).unwrap()));
        assert_eq!(got, r#"{"c":{"2":5,"10":4,"":7,"B":6,"b":3,"m":0,"n":100,"x":1,"aa":[{"y":2,"zz":1}],"ab":2,"zz":1.5,"é":1,"ü":8,"€":9},"t":"encrypted"}"#);
        // What the RETURNING path gives for the same row text.
        let pg = r#"{"c": {"": 7, "2": 5, "B": 6, "b": 3, "m": 0, "n": 100, "x": 1.0000000000000000001, "10": 4, "aa": [{"y": 2, "zz": 1}], "ab": 2, "zz": 1.50, "é": 1, "ü": 8, "€": 9}, "t": "encrypted"}"#;
        assert_eq!(js::stringify(&js::parse(pg).unwrap()), got);
        assert_eq!(js::stringify(&stored_content(json!("ZW5j"))), r#"{"c":"ZW5j","t":"encrypted"}"#);
        assert_eq!(js::stringify(&stored_content(json!({"k": [buffer_value(&[1, 2])], "i": js::num(f64::INFINITY)}))), r#"{"c":{"i":null,"k":["AQI="]},"t":"encrypted"}"#);
    }

    #[test]
    fn an_attachment_is_used_once() {
        let slot = |n: usize| json!({"_placeholder": true, "num": n});
        let bufs = [vec![1], vec![2]];
        assert_eq!(reconstruct(json!(["e", slot(1), {"a": slot(0)}]), &bufs).unwrap(), json!(["e", buffer_value(&[2]), {"a": buffer_value(&[1])}]));
        assert!(reconstruct(json!(["e", slot(0), {"a": slot(0)}]), &bufs).is_err());
        assert!(reconstruct(json!(["e", slot(2)]), &bufs).is_err());
    }

    #[test]
    fn encode_binary() {
        let v = json!(["e", {"a": buffer_value(&[1, 2]), "b": [buffer_value(&[3])]}]);
        let (s, b) = encode(EVENT, "/", Some(4.0), Some(&v));
        assert_eq!(s, r#"52-4["e",{"a":{"_placeholder":true,"num":0},"b":[{"_placeholder":true,"num":1}]}]"#);
        assert_eq!(b, vec![vec![1, 2], vec![3]]);
        let (s, _) = encode(CONNECT_ERROR, "/x", None, Some(&json!({"message": "Invalid namespace"})));
        assert_eq!(s, r#"4/x,{"message":"Invalid namespace"}"#);
        let mut out = String::new();
        write_json(&mut out, &json!([buffer_value(&[7, 8, 9]), {"b": buffer_value(&[1]), "x": [1.5, "é\n"]}]));
        assert_eq!(out, r#"["BwgJ",{"b":"AQ==","x":[1.5,"é\n"]}]"#);
    }

    #[test]
    fn encode_event_matches_encode() {
        let cases = [
            json!(null),
            json!({"t": "x", "b": [1, 2.5, "\u{2028}\u{0}é😀"], "1": true}),
            json!([buffer_value(&[1, 2]), {"k": buffer_value(&[])}]),
            json!("plain"),
        ];
        for ev in ["update", "", "e\"v"] {
            for p in &cases {
                let out = encode_event(ev, p);
                let (s, b) = encode(EVENT, "/", None, Some(&json!([ev, p])));
                assert_eq!(out.text(), format!("4{}", s));
                assert_eq!(out.atts().len(), b.len());
            }
        }
    }

    #[test]
    fn client_json_is_never_a_buffer() {
        let forged = decode_string(r#"2["e",{"\u0000buffer":"AQI="}]"#).unwrap().data.unwrap();
        assert!(!has_binary(&forged));
        assert_eq!(encode(EVENT, "/", None, Some(&forged)).0, r#"2["e",{"\u0000buffer":"AQI="}]"#);
    }
}
