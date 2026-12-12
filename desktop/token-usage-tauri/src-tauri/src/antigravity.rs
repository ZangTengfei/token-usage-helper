//! Fallback collector for Antigravity / Antigravity CLI sessions whose
//! `gen_metadata` rows lack `field 4` token counters (e.g. `chatcmpl-*` responses).
//! Rows that already contain real `field 4` token counters are skipped so there
//! is zero double-counting with `tokscale`.

use crate::model::{self, HourRow, Row};
use chrono::{FixedOffset, TimeZone};
use rusqlite::{Connection, OpenFlags};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    time::{Duration, UNIX_EPOCH},
};

enum PbVal<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
    Fixed,
}

fn read_varint(data: &[u8], pos: &mut usize) -> Option<u64> {
    let mut val = 0u64;
    let mut shift = 0u32;
    while *pos < data.len() {
        let b = data[*pos];
        *pos += 1;
        val |= ((b & 0x7f) as u64).checked_shl(shift)?;
        if b & 0x80 == 0 {
            return Some(val);
        }
        shift += 7;
        if shift >= 64 {
            return None;
        }
    }
    None
}

fn next_field<'a>(data: &'a [u8], pos: &mut usize) -> Option<(u32, PbVal<'a>)> {
    if *pos >= data.len() {
        return None;
    }
    let tag = read_varint(data, pos)?;
    let field = (tag >> 3) as u32;
    let wire = (tag & 0x7) as u8;
    match wire {
        0 => Some((field, PbVal::Varint(read_varint(data, pos)?))),
        1 => {
            if *pos + 8 > data.len() {
                return None;
            }
            *pos += 8;
            Some((field, PbVal::Fixed))
        }
        2 => {
            let len = read_varint(data, pos)? as usize;
            let end = pos.checked_add(len)?;
            if end > data.len() {
                return None;
            }
            let slice = &data[*pos..end];
            *pos = end;
            Some((field, PbVal::Bytes(slice)))
        }
        5 => {
            if *pos + 4 > data.len() {
                return None;
            }
            *pos += 4;
            Some((field, PbVal::Fixed))
        }
        _ => None,
    }
}

fn parse_step_metadata(data: &[u8]) -> (Option<String>, Option<i64>) {
    let mut pos = 0;
    let mut ts = None;
    let mut resp_id = None;
    while let Some((field, val)) = next_field(data, &mut pos) {
        match (field, val) {
            (1, PbVal::Bytes(bytes)) => {
                let mut sub = 0;
                while let Some((sf, sv)) = next_field(bytes, &mut sub) {
                    if sf == 1 {
                        if let PbVal::Varint(v) = sv {
                            if v >= 1_000_000_000 {
                                ts = Some(v as i64);
                            }
                        }
                    }
                }
            }
            (35, PbVal::Bytes(bytes)) => {
                if let Ok(s) = std::str::from_utf8(bytes) {
                    if !s.is_empty() {
                        resp_id = Some(s.to_string());
                    }
                }
            }
            _ => {}
        }
    }
    (resp_id, ts)
}

struct FallbackTurn {
    model: String,
    resp_id: Option<String>,
    ts_secs: Option<i64>,
    input: u64,
    output: u64,
}

fn parse_gen_metadata_fallback(blob: &[u8]) -> Option<FallbackTurn> {
    let mut pos = 0;
    let mut inner: Option<&[u8]> = None;
    while let Some((field, val)) = next_field(blob, &mut pos) {
        if field == 1 {
            if let PbVal::Bytes(bytes) = val {
                inner = Some(bytes);
                break;
            }
        }
    }
    let inner = inner?;
    let mut ipos = 0;
    let mut has_real_tokens = false;
    let mut resp_id: Option<String> = None;
    let mut model: Option<String> = None;
    let mut ts_secs: Option<i64> = None;
    let mut input = 0u64;
    let mut output = 0u64;

    while let Some((field, val)) = next_field(inner, &mut ipos) {
        match (field, val) {
            (4, PbVal::Bytes(usage)) => {
                let mut upos = 0;
                while let Some((uf, uv)) = next_field(usage, &mut upos) {
                    match (uf, uv) {
                        (2 | 3 | 4 | 5 | 9 | 10, PbVal::Varint(v)) if v > 0 => {
                            has_real_tokens = true;
                        }
                        (7, PbVal::Bytes(bytes)) => {
                            if let Ok(s) = std::str::from_utf8(bytes) {
                                if !s.is_empty() {
                                    resp_id = Some(s.to_string());
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            (9, PbVal::Bytes(ctx)) => {
                let mut cpos = 0;
                while let Some((cf, cv)) = next_field(ctx, &mut cpos) {
                    match (cf, cv) {
                        (1, PbVal::Varint(v)) if v >= 1_000_000_000 => {
                            ts_secs = Some(v as i64);
                        }
                        (10, PbVal::Bytes(sub)) => {
                            let mut spos = 0;
                            while let Some((sf, sv)) = next_field(sub, &mut spos) {
                                if sf == 1 {
                                    if let PbVal::Varint(v) = sv {
                                        input = input.max(v);
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            (2, PbVal::Bytes(msg)) => {
                let mut mpos = 0;
                while let Some((mf, mv)) = next_field(msg, &mut mpos) {
                    if mf == 4 {
                        if let PbVal::Varint(v) = mv {
                            output = output.saturating_add(v);
                        }
                    }
                }
            }
            (19, PbVal::Bytes(bytes)) => {
                if let Ok(s) = std::str::from_utf8(bytes) {
                    let trimmed = s.trim();
                    if !trimmed.is_empty() {
                        model = Some(trimmed.to_string());
                    }
                }
            }
            _ => {}
        }
    }

    if has_real_tokens {
        return None;
    }
    let model = model?;
    if input == 0 && output == 0 {
        return None;
    }
    Some(FallbackTurn {
        model,
        resp_id,
        ts_secs,
        input,
        output,
    })
}

fn open_db(path: &Path) -> Option<(Connection, Option<tempfile::TempDir>)> {
    let wal_path = PathBuf::from(format!("{}-wal", path.display()));
    let shm_path = PathBuf::from(format!("{}-shm", path.display()));
    let has_wal = fs::metadata(&wal_path).map(|m| m.len() > 0).unwrap_or(false);
    if has_wal {
        let dir = tempfile::Builder::new()
            .prefix("ag-wal-")
            .tempdir()
            .ok()?;
        let name = path.file_name()?;
        let staged = dir.path().join(name);
        fs::copy(path, &staged).ok()?;
        let _ = fs::copy(&wal_path, dir.path().join(format!("{}-wal", name.to_string_lossy())));
        let _ = fs::copy(&shm_path, dir.path().join(format!("{}-shm", name.to_string_lossy())));
        let conn = Connection::open(&staged).ok()?;
        let _ = conn.busy_timeout(Duration::from_secs(1));
        return Some((conn, Some(dir)));
    }
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let _ = conn.busy_timeout(Duration::from_secs(1));
    let _ = conn.execute_batch("PRAGMA query_only=ON");
    Some((conn, None))
}

pub fn collect_fallback(home: &Path, gemini_cli_home: Option<&Path>) -> (Vec<Row>, Vec<HourRow>) {
    let cli_root = gemini_cli_home
        .map(Path::to_path_buf)
        .unwrap_or_else(|| home.join(".gemini"));
    let roots = [
        home.join(".gemini/antigravity/conversations"),
        cli_root.join("antigravity-cli/conversations"),
    ];

    let tz = FixedOffset::east_opt(8 * 3600).expect("UTC+8 valid");
    let first_date = model::first();
    let today = model::today();
    let today_str = today.to_string();
    let yesterday_str = (today - chrono::Duration::days(1)).to_string();

    let mut seen_resp_ids: HashSet<String> = HashSet::new();
    let mut daily: BTreeMap<(String, String), (u64, u64)> = BTreeMap::new();
    let mut hourly: BTreeMap<String, HourRow> = BTreeMap::new();

    for root in &roots {
        let Ok(entries) = fs::read_dir(root) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("db") {
                continue;
            }
            let mtime_secs = fs::metadata(&path)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64);

            let Some((conn, _stage_guard)) = open_db(&path) else {
                continue;
            };

            let mut step_ts: HashMap<String, i64> = HashMap::new();
            let mut max_step_ts: Option<i64> = None;
            if let Ok(mut stmt) = conn.prepare("SELECT metadata FROM steps WHERE metadata IS NOT NULL")
            {
                if let Ok(mut rows) = stmt.query([]) {
                    while let Ok(Some(row)) = rows.next() {
                        if let Ok(blob) = row.get::<_, Vec<u8>>(0) {
                            let (rid, ts) = parse_step_metadata(&blob);
                            if let Some(t) = ts {
                                max_step_ts = Some(max_step_ts.map_or(t, |m| m.max(t)));
                                if let Some(id) = rid {
                                    step_ts.insert(id, t);
                                }
                            }
                        }
                    }
                }
            }

            let Ok(mut stmt) = conn.prepare("SELECT data FROM gen_metadata ORDER BY idx") else {
                continue;
            };
            let Ok(mut rows) = stmt.query([]) else {
                continue;
            };
            while let Ok(Some(row)) = rows.next() {
                let Ok(blob) = row.get::<_, Vec<u8>>(0) else {
                    continue;
                };
                let Some(turn) = parse_gen_metadata_fallback(&blob) else {
                    continue;
                };
                if let Some(rid) = &turn.resp_id {
                    if !seen_resp_ids.insert(rid.clone()) {
                        continue;
                    }
                }
                let ts = turn
                    .ts_secs
                    .or_else(|| turn.resp_id.as_ref().and_then(|id| step_ts.get(id).copied()))
                    .or(max_step_ts)
                    .or(mtime_secs);
                let Some(ts) = ts else {
                    continue;
                };
                let Some(dt) = tz.timestamp_opt(ts, 0).single() else {
                    continue;
                };
                let date_str = dt.format("%Y-%m-%d").to_string();
                if date_str < first_date || date_str > today_str {
                    continue;
                }
                let entry = daily.entry((date_str.clone(), turn.model.clone())).or_insert((0, 0));
                entry.0 = entry.0.saturating_add(turn.input);
                entry.1 = entry.1.saturating_add(turn.output);

                if date_str == today_str || date_str == yesterday_str {
                    let hour_key = dt.format("%Y-%m-%d %H:00").to_string();
                    let h = hourly.entry(hour_key.clone()).or_insert_with(|| HourRow {
                        hour: hour_key,
                        clients: Vec::new(),
                        models: Vec::new(),
                        input: 0,
                        output: 0,
                        cache_read: 0,
                        cache_write: 0,
                    });
                    if !h.clients.iter().any(|c| c == "antigravity") {
                        h.clients.push("antigravity".to_string());
                    }
                    if !h.models.iter().any(|m| m == &turn.model) {
                        h.models.push(turn.model.clone());
                    }
                    h.input = h.input.saturating_add(turn.input);
                    h.output = h.output.saturating_add(turn.output);
                }
            }
        }
    }

    let daily_rows = daily
        .into_iter()
        .map(|((date, model), (input, output))| Row {
            date,
            client: "antigravity".to_string(),
            model,
            input,
            output,
            cache_read: 0,
            cache_write: 0,
            reasoning: 0,
            unavailable: Vec::new(),
        })
        .collect();
    let hour_rows = hourly.into_values().collect();
    (daily_rows, hour_rows)
}

pub fn merge_rows(base: &mut Vec<Row>, extra: Vec<Row>) {
    if extra.is_empty() {
        return;
    }
    let mut map: BTreeMap<(String, String, String), Row> = BTreeMap::new();
    for row in base.drain(..).chain(extra.into_iter()) {
        let key = (row.date.clone(), row.client.clone(), row.model.clone());
        let entry = map.entry(key).or_insert_with(|| Row {
            date: row.date.clone(),
            client: row.client.clone(),
            model: row.model.clone(),
            input: 0,
            output: 0,
            cache_read: 0,
            cache_write: 0,
            reasoning: 0,
            unavailable: Vec::new(),
        });
        entry.input = entry.input.saturating_add(row.input);
        entry.output = entry.output.saturating_add(row.output);
        entry.cache_read = entry.cache_read.saturating_add(row.cache_read);
        entry.cache_write = entry.cache_write.saturating_add(row.cache_write);
        entry.reasoning = entry.reasoning.saturating_add(row.reasoning);
        for u in row.unavailable {
            if !entry.unavailable.contains(&u) {
                entry.unavailable.push(u);
            }
        }
    }
    *base = map.into_values().collect();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn varint(mut v: u64) -> Vec<u8> {
        let mut out = Vec::new();
        loop {
            let mut b = (v & 0x7f) as u8;
            v >>= 7;
            if v != 0 {
                b |= 0x80;
            }
            out.push(b);
            if v == 0 {
                break;
            }
        }
        out
    }

    fn pb_int(field: u32, v: u64) -> Vec<u8> {
        let mut out = varint((field as u64) << 3);
        out.extend(varint(v));
        out
    }

    fn pb_bytes(field: u32, data: &[u8]) -> Vec<u8> {
        let mut out = varint(((field as u64) << 3) | 2);
        out.extend(varint(data.len() as u64));
        out.extend_from_slice(data);
        out
    }

    #[test]
    fn fallback_skips_real_f4_and_collects_chatcmpl_with_dedup_and_wal() {
        let home = tempfile::tempdir().unwrap();
        let ts = FixedOffset::east_opt(8 * 3600)
            .unwrap()
            .from_local_datetime(
                &model::today().and_hms_opt(14, 0, 0).unwrap(),
            )
            .unwrap()
            .timestamp() as u64;

        // 1) Antigravity DB with WAL containing:
        //    - idx 0: real f4 tokens (must be skipped)
        //    - idx 1: chatcmpl-1 without f4 tokens (must be collected via f9.10.1 + f2.4 + step ts)
        let ag_dir = home.path().join(".gemini/antigravity/conversations");
        fs::create_dir_all(&ag_dir).unwrap();
        let ag_db = ag_dir.join("conv1.db");
        let conn = Connection::open(&ag_db).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE steps (idx INTEGER, metadata BLOB);
             CREATE TABLE gen_metadata (idx INTEGER, data BLOB, size INTEGER);",
        )
        .unwrap();

        let step_meta = [
            pb_bytes(1, &pb_int(1, ts)),
            pb_bytes(35, b"chatcmpl-1"),
        ]
        .concat();
        conn.execute("INSERT INTO steps VALUES (0, ?)", [&step_meta])
            .unwrap();

        let real_usage = [
            pb_int(1, 1525),
            pb_int(2, 100),
            pb_int(3, 50),
            pb_bytes(7, b"google-direct-1"),
        ]
        .concat();
        let real_blob = pb_bytes(
            1,
            &[
                pb_bytes(4, &real_usage),
                pb_bytes(19, b"gemini-4-hydrogen"),
            ]
            .concat(),
        );
        conn.execute(
            "INSERT INTO gen_metadata VALUES (0, ?, ?)",
            (&real_blob, real_blob.len() as i64),
        )
        .unwrap();

        let chatcmpl_usage = [pb_int(1, 1462), pb_bytes(7, b"chatcmpl-1")].concat();
        let ctx_9 = pb_bytes(10, &pb_int(1, 43000));
        let msg_a = pb_bytes(2, &pb_int(4, 240));
        let msg_b = pb_bytes(2, &pb_int(4, 160));
        let chatcmpl_blob = pb_bytes(
            1,
            &[
                msg_a,
                msg_b,
                pb_bytes(4, &chatcmpl_usage),
                pb_bytes(9, &ctx_9),
                pb_bytes(19, b"gemini-4-hydrogen"),
            ]
            .concat(),
        );
        conn.execute(
            "INSERT INTO gen_metadata VALUES (1, ?, ?)",
            (&chatcmpl_blob, chatcmpl_blob.len() as i64),
        )
        .unwrap();
        // Keep conn open so WAL frames remain uncheckpointed on disk.

        // 2) Duplicate chatcmpl-1 in antigravity-cli (must be deduplicated)
        let cli_dir = home.path().join(".gemini/antigravity-cli/conversations");
        fs::create_dir_all(&cli_dir).unwrap();
        let cli_conn = Connection::open(cli_dir.join("conv1.db")).unwrap();
        cli_conn
            .execute_batch(
                "CREATE TABLE steps (idx INTEGER, metadata BLOB);
                 CREATE TABLE gen_metadata (idx INTEGER, data BLOB, size INTEGER);",
            )
            .unwrap();
        cli_conn
            .execute(
                "INSERT INTO gen_metadata VALUES (0, ?, ?)",
                (&chatcmpl_blob, chatcmpl_blob.len() as i64),
            )
            .unwrap();
        drop(cli_conn);

        let (rows, hours) = collect_fallback(home.path(), None);
        drop(conn);

        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].client, "antigravity");
        assert_eq!(rows[0].model, "gemini-4-hydrogen");
        assert_eq!(rows[0].input, 43000);
        assert_eq!(rows[0].output, 400);
        assert_eq!(hours.len(), 1);
        assert_eq!(hours[0].input, 43000);
        assert_eq!(hours[0].output, 400);

        let mut base = vec![Row {
            date: model::today().to_string(),
            client: "antigravity".into(),
            model: "gemini-4-hydrogen".into(),
            input: 100,
            output: 50,
            cache_read: 0,
            cache_write: 0,
            reasoning: 0,
            unavailable: Vec::new(),
        }];
        merge_rows(&mut base, rows);
        assert_eq!(base.len(), 1);
        assert_eq!(base[0].input, 43100);
        assert_eq!(base[0].output, 450);
    }
}
