#!/usr/bin/env python3
"""身体问题索引 · 题录与统计数字机械核查脚本（手动运行，不接入构建门禁）。

核查范围（无需密钥，调用 NCBI PubMed esummary 公开接口，限速 <= 2.4 次/秒，带本地原子写入缓存）：
1. 语料扫描完整性：校验条目数与有效出处条数非零，逐行解析「## 出处」小节（仅匹配横向空白），捕获以 `- [` 或 `-[` 开头却格式失配的候选行，以及同篇重复的 `[n]` 编号；
2. PMID 真伪与查询状态分离：校验 NCBI 响应结构与返回 UID，异常批次与漏返 UID 自动重试（最多 3 次），重试耗尽单列为「查询失败」（退出码 2，绝不写入负缓存）。仅当 NCBI 明确返回该 UID `cannot get document summary` 时才确认为「查无记录」，历史未确认的旧 `not_found` 缓存会在下次常规运行时自动重查；
3. 单条 PMID 与单条 DOI 一致性，以及单条 PMID 的首作者姓氏、出版年份辅助核对；
4. PubMed 撤稿（Retracted Publication / Retraction）或关注声明（Expression of Concern / Withdrawn）标记；
5. 文献类型与证据等级（A / B）核对：
   - A 级优先拦截明确冲突类型（Editorial、Comment、Letter、研究或系统综述方案、范围综述、叙述性综述、非系统文献综述、普通综述、临床试验、观察性研究、病例报告、教材章节等），标题或来源含 guideline / systematic review / Cochrane 等词不予放行；
   - 无冲突且带人工确认签注（`A（国际共识）`、`A（学会立场声明）`、`A/指南`）的条目允许通过，并在报告单列；
   - 无冲突且 PubMed `pubtype` 含正式类型（Systematic Review / Meta-Analysis / Network Meta-Analysis / Practice Guideline / Guideline）的条目直接通过；
   - 无冲突但缺少正式 A 级 `pubtype`、仅凭标题关键词、临床路径（care pathway）、Cochrane 来源、CPG 页码或未签注共识线索识别的条目列为「A 级待核」（`--strict` 下不判失败）；
6. 正文统计数字溯源：修正千分位逗号按数字边界归一（如 `1,234人` 提取为 `1234`），覆盖中英文统计单位，按十进制标准四舍五入（`ROUND_HALF_UP`）核对是否出现在该段所引出处的「关键数字」中。

【没核什么：过了本脚本 != 文献已核实】
在 20 处人工埋错盲测（错 PMID、等级抬高、数字改动、结论说反各 5 处）中，机械核查基线总检出为 10/20，其中「结论说反」检出为 0/5。
以下事项本脚本未做核验，必须由人工对照文献摘要与全文逐篇审读：
- 未核「结论说反、因果夸大、人群外推与就医分寸」：只要题录与数字对得上，正文把阴性结论反写成阳性结论时脚本检出为 0/5；
- 未核「出处栏自身是否抄错论文原文数字」，也未区分同段数字的单位归属：PubMed esummary 不含论文正文图表，脚本把同一自然段所引全部出处的「关键数字」合并为无单位数值池，按十进制标准四舍五入（`ROUND_HALF_UP`，例如 `66.5` 保留整数只匹配 `67`、不匹配 `66`）核对，且跳过「我们的做法」经验动作剂量；
- 未核「作者顺序与短姓氏撞名」：首作者核对仅提取条目开头首个长度 >= 3 的拉丁姓氏词干，在 PubMed 全体作者名单中做去连字符/撇号的子串匹配，并对含 `booktitle`（如 StatPearls / Bookshelf）或机构署名条目豁免作者与年份核对；
- 未核「多 PMID 行内的逐一配对」：同一条出处含多个 PMID 或多个 DOI 时，仅逐个查验 PMID 真伪与撤稿状态，跳过 PMID 与 DOI、作者、年份的配对核对；
- 未核「B 级中的非随机临床试验，以及 C 级 / D 级 / 机构科普的文献类型」：因早期随机试验在 PubMed 未必细标 `Randomized Controlled Trial`，B 级把泛标的 `Clinical Trial` / `Controlled Clinical Trial` 一并豁免，C 级、D 级与机构科普不做 PubMed `pubtype` 核验；
- 撤稿与关注声明状态仅代表本地缓存拉取当日的 PubMed 记录，后续新增撤稿须加 `--refetch` 刷新缓存后才能检出。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from pathlib import Path
from typing import Callable

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CACHE = ROOT / ".vitepress" / "cache" / "pubmed-esummary-cache.json"
USER_AGENT = "body-asymmetry-guide-citation-checker/2.0"
BATCH_SIZE = 150
RATE_SLEEP_SECONDS = 0.42  # <= 2.38 req/s，遵守 NCBI 无 API key 3 req/s 上限

# 数字边界千分位逗号：兼容 1,234人 / 29,618名 / 3,135,473例 等紧接中文字符的场景
THOUSAND_COMMA_RE = re.compile(r"(?<=\d),(?=\d{3}(?:,\d{3})*(?!\d))")

# 正文统计数字及中英文统计单位（仅匹配横向空白）
STAT_UNIT_RE = re.compile(
    r"(?<![A-Za-z0-9.\-])(\d+(?:\.\d+)?)[ \t]*"
    r"(%|人|名|例|项研究|项试验|项调查|项随机|项观察|项队列|项横断面|项系统综述|项荟萃"
    r"|篇|份肩部临床实践指南|份临床指南|份指南|条指南|个研究"
    r"|participants?\b|subjects?\b|patients?\b|cases?\b|studies\b|trials?\b|RCTs?\b)",
    re.I,
)

# 出处行解析：严格使用横向空白 [ \t]，不跨行吞并
REF_LINE_RE = re.compile(r"^-[ \t]+`?\[(\d+)\]`?[ \t]+(\S.*)$")
REF_CANDIDATE_RE = re.compile(r"^[ \t]*-[ \t]*`?\[")
PMID_RE = re.compile(r"PMID:[ \t]*(\d+)", re.I)
ERRATUM_PAREN_PMID_RE = re.compile(r"[（(][^）)]*勘误[^）)]*PMID:[ \t]*\d+[^）)]*[）)]", re.I)

# A 级分级判据常量
FORMAL_A_PUBTYPES = frozenset({
    "systematic review",
    "meta-analysis",
    "network meta-analysis",
    "practice guideline",
    "guideline",
})

HARD_CONFLICT_A_PUBTYPES = frozenset({
    "editorial",
    "comment",
    "letter",
    "news",
    "newspaper article",
    "clinical trial protocol",
    "randomized controlled trial",
    "clinical trial",
    "controlled clinical trial",
    "pragmatic clinical trial",
    "equivalence trial",
    "observational study",
    "case reports",
    "scoping review",
    "published erratum",
    "personal narrative",
    "autobiography",
    "biography",
    "interview",
    "lectures",
    "legal case",
    "patient education handout",
})

PROTOCOL_TITLE_RE = re.compile(
    r"\b(?:study protocol|systematic review protocol|review protocol|meta-analysis protocol"
    r"|guideline protocol|trial protocol|protocol for a|a protocol for)\b"
    r"|[:\-–—][ \t]*(?:a[ \t]+)?protocol\b"
    r"|(?:系统综述方案|荟萃分析方案|研究方案|试验方案)",
    re.I,
)

COMMENTARY_TITLE_RE = re.compile(
    r"^(?:editorial|commentary|comment on|letter to the editor|author response|reply to|response to)\b"
    r"|\b(?:letter to the editor|editorial comment|invited commentary)\b"
    r"|(?:^|[：:(（])(?:社论|述评|读者来信)(?:$|[：:)）\s])",
    re.I,
)

NON_A_REVIEW_TITLE_RE = re.compile(
    r"\b(?:scoping review|narrative review|umbrella scoping review|critically appraised topic|rapid narrative review)\b"
    r"|(?<!systematic\s)(?<!systematic\sand\s)\b(?:literature|clinical|mini|comprehensive|integrative|state-of-the-art|updated?)\s+review\b"
    r"|(?<!systematic\s)(?<!scoping\s)(?<!narrative\s)(?:^|[:\-–—]\s*)(?:a\s+)?review(?:\s+of\b|\.?$)",
    re.I,
)

CONFIRMED_A_NOTE_RE = re.compile(
    r"证据等级[：:\s]*\**\s*(A[（(](?:国际共识|学会立场声明)[）)]|A/指南)"
)


def _default_esummary_fetcher(chunk: list[str]) -> dict:
    url = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi"
    data = urllib.parse.urlencode({
        "db": "pubmed",
        "retmode": "json",
        "id": ",".join(chunk),
    }).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=25) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _is_valid_positive_record(pid: str, rec: object) -> bool:
    return (
        isinstance(rec, dict)
        and str(rec.get("uid", "")) == pid
        and "error" not in rec
        and not rec.get("not_found")
        and isinstance(rec.get("pubtype"), list)
    )


def _is_confirmed_not_found_record(pid: str, rec: object) -> bool:
    return (
        isinstance(rec, dict)
        and rec.get("not_found") is True
        and rec.get("not_found_confirmed") is True
        and str(rec.get("uid", "")) == pid
    )


def _atomic_write_json(target_path: Path, data_obj: dict) -> None:
    target_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target_path.parent / f".{target_path.name}.tmp.{os.getpid()}.{time.time_ns()}"
    payload_text = json.dumps(data_obj, ensure_ascii=False, indent=1)
    try:
        with open(tmp_path, "w", encoding="utf-8") as fh:
            fh.write(payload_text)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, target_path)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def load_or_fetch_pubmed(
    pmids: set[str],
    cache_path: Path,
    force_refetch: bool = False,
    fetcher: Callable[[list[str]], dict] | None = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> tuple[dict[str, dict], dict]:
    """读取或在线拉取 PubMed esummary 记录。

    安全约束：
    - 仅接受结构完整且 `uid == pid` 的正缓存，或带 `not_found_confirmed: True` 的确认负缓存；
    - 历史未确认的 `{"not_found": True}` 缓存自动失效重查；
    - 顶层 `error`、空 `result`、漏返 `uid`、HTTP 异常或其它单条错误一律重试（最多 3 次），
      耗尽后记入 `meta["query_failures"]`，绝不写入 `not_found` 负缓存。
    """
    active_fetcher = fetcher or _default_esummary_fetcher
    clean_pmids = {str(p).strip() for p in pmids if str(p).strip()}

    cached_records: dict[str, dict] = {}
    cache_warnings: list[str] = []
    cache_updated_at = ""
    legacy_unconfirmed_dropped = 0
    malformed_dropped = 0

    if cache_path.exists() and not force_refetch:
        try:
            raw = json.loads(cache_path.read_text(encoding="utf-8"))
        except Exception as exc:
            msg = f"读取本地 PubMed 缓存失败（{cache_path}）：{exc}，已忽略损坏缓存并重新查询"
            cache_warnings.append(msg)
            sys.stderr.write(f"[警告] {msg}\n")
            raw = None

        if raw is not None:
            if not isinstance(raw, dict) or not isinstance(raw.get("records"), dict):
                msg = f"本地 PubMed 缓存结构不合法（{cache_path}）：缺少 records 字典，已重新查询"
                cache_warnings.append(msg)
                sys.stderr.write(f"[警告] {msg}\n")
            else:
                cache_updated_at = str(raw.get("updated_at") or "").strip()
                if not cache_updated_at:
                    mtime = cache_path.stat().st_mtime
                    cache_updated_at = time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(mtime))
                for k, rec in raw["records"].items():
                    pid = str(k).strip()
                    if _is_valid_positive_record(pid, rec) or _is_confirmed_not_found_record(pid, rec):
                        cached_records[pid] = rec
                    elif isinstance(rec, dict) and rec.get("not_found") and not rec.get("not_found_confirmed"):
                        legacy_unconfirmed_dropped += 1
                    else:
                        malformed_dropped += 1

                if legacy_unconfirmed_dropped > 0:
                    msg = f"本地缓存中发现 {legacy_unconfirmed_dropped} 条未确认的历史 not_found 记录，本次已自动重查"
                    cache_warnings.append(msg)
                    sys.stderr.write(f"[提示] {msg}\n")
                if malformed_dropped > 0:
                    msg = f"本地缓存中发现 {malformed_dropped} 条结构残缺或含错误的记录，已丢弃并重查"
                    cache_warnings.append(msg)
                    sys.stderr.write(f"[警告] {msg}\n")

    missing = sorted(clean_pmids) if force_refetch else sorted(p for p in clean_pmids if p not in cached_records)
    query_failures: dict[str, str] = {}

    meta = {
        "cache_path": str(cache_path),
        "cache_updated_at": cache_updated_at,
        "cache_warnings": cache_warnings,
        "cache_hit_count": len(clean_pmids) - len(missing),
        "fetched_count": 0,
        "http_requests": 0,
        "http_failures": 0,
        "query_failures": query_failures,
        "network_seconds": 0.0,
    }

    if missing:
        t0 = time.perf_counter()
        cache_dirty = False

        for i in range(0, len(missing), BATCH_SIZE):
            chunk = missing[i : i + BATCH_SIZE]
            if i > 0:
                sleep_fn(RATE_SLEEP_SECONDS)

            pending = list(chunk)
            last_reasons: dict[str, str] = {}

            for attempt in range(3):
                if not pending:
                    break
                if attempt > 0:
                    sleep_fn(0.9 * attempt)

                meta["http_requests"] += 1
                try:
                    payload = active_fetcher(list(pending))
                except Exception as exc:
                    meta["http_failures"] += 1
                    for pid in pending:
                        last_reasons[pid] = f"请求或 JSON 解析失败: {exc}"
                    continue

                if not isinstance(payload, dict):
                    meta["http_failures"] += 1
                    for pid in pending:
                        last_reasons[pid] = "响应顶层非 JSON 对象"
                    continue

                if "error" in payload:
                    meta["http_failures"] += 1
                    err_text = str(payload.get("error"))
                    for pid in pending:
                        last_reasons[pid] = f"NCBI 顶层错误: {err_text}"
                    continue

                res_obj = payload.get("result")
                if not isinstance(res_obj, dict) or not isinstance(res_obj.get("uids"), list):
                    meta["http_failures"] += 1
                    for pid in pending:
                        last_reasons[pid] = "响应缺少合法的 result 字典或 result.uids 列表"
                    continue

                returned_uids = {str(u).strip() for u in res_obj["uids"]}
                still_pending: list[str] = []

                for pid in pending:
                    if pid not in returned_uids or pid not in res_obj or not isinstance(res_obj.get(pid), dict):
                        still_pending.append(pid)
                        last_reasons[pid] = "NCBI 响应漏返该 PMID"
                        continue

                    entry = res_obj[pid]
                    entry_uid = str(entry.get("uid", "")).strip()
                    if entry_uid != pid:
                        still_pending.append(pid)
                        last_reasons[pid] = f"返回记录 uid={entry_uid!r} 与请求 PMID {pid} 不匹配"
                        continue

                    if "error" in entry:
                        err_msg = str(entry.get("error") or "").strip()
                        if "cannot get document summary" in err_msg.lower():
                            cached_records[pid] = {
                                "uid": pid,
                                "not_found": True,
                                "not_found_confirmed": True,
                                "ncbi_error": err_msg,
                            }
                            meta["fetched_count"] += 1
                            cache_dirty = True
                        else:
                            still_pending.append(pid)
                            last_reasons[pid] = f"NCBI 单条记录错误: {err_msg}"
                        continue

                    if not isinstance(entry.get("pubtype"), list):
                        still_pending.append(pid)
                        last_reasons[pid] = "NCBI 返回记录缺少 pubtype 列表"
                        continue

                    cached_records[pid] = entry
                    meta["fetched_count"] += 1
                    cache_dirty = True

                if still_pending:
                    meta["http_failures"] += 1
                pending = still_pending

            for pid in pending:
                query_failures[pid] = last_reasons.get(pid, "重试 3 次后仍未获得合法 PubMed 记录")

        meta["network_seconds"] = round(time.perf_counter() - t0, 3)

        if cache_dirty or legacy_unconfirmed_dropped > 0 or malformed_dropped > 0:
            now_ts = time.strftime("%Y-%m-%dT%H:%M:%S%z")
            meta["cache_updated_at"] = now_ts
            cache_obj = {
                "updated_at": now_ts,
                "total_cached_pmids": len(cached_records),
                "records": cached_records,
            }
            try:
                _atomic_write_json(cache_path, cache_obj)
            except Exception as exc:
                msg = f"原子写入本地 PubMed 缓存失败（{cache_path}）：{exc}"
                cache_warnings.append(msg)
                sys.stderr.write(f"[警告] {msg}\n")

    return cached_records, meta


def extract_ref_numbers(text: str) -> list[str]:
    """提取出处关键数字中的数值字符串（先按数字边界去千分位逗号，并剥离 PMID / DOI / URL / 题录年份头）。"""
    m = re.search(r"关键数字(?:与结论)?[：:][ \t]*(.*)$", text)
    target = m.group(1) if m else text
    target = re.sub(r"https?://\S+", " ", target)
    target = re.sub(r"doi:[ \t]*\S+", " ", target, flags=re.I)
    target = re.sub(r"PMID:[ \t]*\d+", " ", target, flags=re.I)
    target = THOUSAND_COMMA_RE.sub("", target)
    vals = list(re.findall(r"(?<![A-Za-z0-9.\-])\d+(?:\.\d+)?", target))
    if "1/3" in target:
        vals.extend(["33.3", "33.33", "0.33"])
    if "1/2" in target:
        vals.extend(["50", "50.0", "0.5"])
    if "2/3" in target:
        vals.extend(["66.7", "66.67", "0.67"])
    return vals


def number_matches_with_rounding(body_num_str: str, ref_num_strs: list[str | float | int]) -> bool:
    """按十进制精确值或标准四舍五入（ROUND_HALF_UP）匹配出处数字。

    规则：按正文数字的小数位数对出处数字做十进制 `ROUND_HALF_UP` 舍入；
    例如出处 `66.5` 在正文保留整数时只匹配 `67`，不匹配 `66`。
    """
    try:
        b_dec = Decimal(str(body_num_str))
    except InvalidOperation:
        return False

    body_text = str(body_num_str)
    if "." in body_text:
        decimals = len(body_text.split(".")[1])
        quant = Decimal("10") ** (-decimals)
    else:
        quant = Decimal("1")

    for r_item in ref_num_strs:
        try:
            r_dec = Decimal(str(r_item))
        except InvalidOperation:
            continue
        if r_dec == b_dec:
            return True
        if r_dec.quantize(quant, rounding=ROUND_HALF_UP) == b_dec:
            return True
    return False


def extract_dois(line: str) -> list[str]:
    """提取出处行中的 DOI，兼容含圆括号的旧式 Elsevier PII DOI（如 10.1016/0268-0033(95)91396-v）。"""
    out: list[str] = []
    for raw in re.findall(r"10\.\d{4,9}/[^\s\]。；，）]+", line):
        d = raw.lower().rstrip(".,;]")
        while d.endswith(")") and d.count(")") > d.count("("):
            d = d[:-1].rstrip(".,;]")
        if d:
            out.append(d)
    return out


def extract_leading_surname_and_year(line: str) -> tuple[str, int | None]:
    clean = re.sub(r"^`?\[\d+\]`?[ \t]*", "", line).strip()
    clean = clean.lstrip("*")
    if re.match(r"^(?:NICE|NHS|WHO|CDC|AAOS|ACR|JOSPT|OpenStax|StatPearls|TeachMeAnatomy|Kenhub|FMS)\b", clean, re.I):
        return "", None
    sm = re.match(r"^([A-Za-zÀ-ÖØ-öø-ÿ'\-]+)", clean)
    surname = sm.group(1).lower() if sm else ""
    if surname in ("dr", "prof"):
        surname = ""
    ym = re.search(r"\b(19\d{2}|20\d{2})\b", clean[:90])
    year = int(ym.group(1)) if ym else None
    return surname, year


def is_official_guideline_without_pmid(line: str) -> bool:
    return bool(
        re.search(r"\bNICE\b.*\b(?:NG|CG)\d+\b", line, re.I)
        or re.search(r"nice\.org\.uk/guidance/(?:ng|cg)\d+", line, re.I)
    )


def classify_grade_a_record(rec: dict, line: str) -> tuple[str, str]:
    """对单条标为 A 级的 PubMed 记录做分级核验。

    返回值 `(status, reason)`：
    - `"conflict"`：文献类型或标题明确冲突（社论/评论/来信/研究或综述方案/范围综述/叙述性综述/普通综述/临床试验/观察研究等），`--strict` 下判失败；
    - `"confirmed"`：无冲突且人工显式签注 `A（国际共识）` / `A（学会立场声明）` / `A/指南`，放行并在报告单列；
    - `"pass"`：无冲突且 PubMed `pubtype` 含正式系统综述/荟萃分析/临床实践指南类型，直接放行；
    - `"pending"`：无冲突但缺少正式 A 级 `pubtype`，仅凭标题关键词、临床路径、Cochrane 来源、CPG 页码或未签注共识线索识别，列为「待核」（`--strict` 下不判失败）。
    """
    raw_pubtypes = rec.get("pubtype", [])
    pubtypes = [str(pt).lower() for pt in raw_pubtypes]
    pts_set = set(pubtypes)
    clean_title = re.sub(r"[\u200b-\u200f\ufeff]", "", rec.get("title") or rec.get("booktitle") or "").strip()
    title_low = clean_title.lower()
    pages_low = (rec.get("pages") or "").strip().lower()
    source_low = (rec.get("source") or "").strip().lower()

    # 第 1 步：优先拦截明确冲突的文献类型与标题（即使标题带 guideline / systematic review 或来源为 Cochrane 也不放行）
    conflict_pts = sorted(pts_set & HARD_CONFLICT_A_PUBTYPES)
    if conflict_pts:
        return (
            "conflict",
            f"PubMed 文献类型含明确非 A 级冲突项 {conflict_pts}（完整 pubtype={raw_pubtypes}），关键词不能豁免",
        )
    if rec.get("booktitle") and not (pts_set & FORMAL_A_PUBTYPES):
        return (
            "conflict",
            f"PubMed 记录为图书/教材章节（booktitle={rec.get('booktitle')!r}），按规则不能标为 A 级",
        )
    if PROTOCOL_TITLE_RE.search(clean_title):
        return (
            "conflict",
            f"标题显示为研究或系统综述方案（Protocol），尚未产出综述或指南结论（pubtype={raw_pubtypes}）",
        )
    # PubMed 已明确标成系统综述、荟萃分析或指南时，不因标题以 Response to 之类开头就判成述评
    if COMMENTARY_TITLE_RE.search(clean_title) and not (pts_set & FORMAL_A_PUBTYPES):
        return (
            "conflict",
            f"标题显示为社论、述评或读者来信（pubtype={raw_pubtypes}），不能因提及指南或综述放行",
        )
    if "scoping review" in title_low or "范围综述" in line:
        return (
            "conflict",
            f"范围综述（Scoping Review）按库内规则应归 D 级，当前标为 A 级（pubtype={raw_pubtypes}）",
        )
    if "narrative review" in title_low or "叙述性综述" in line or "证据简评" in line:
        return (
            "conflict",
            f"叙述性综述或证据简评按库内规则应归 D 级，当前标为 A 级（pubtype={raw_pubtypes}）",
        )
    if NON_A_REVIEW_TITLE_RE.search(clean_title):
        return (
            "conflict",
            f"标题显示为非系统综述（普通综述 / 临床综述 / 证据简评，pubtype={raw_pubtypes}），不能标为 A 级",
        )

    # 第 2 步：人工确认签注（A（国际共识） / A（学会立场声明） / A/指南）放行并在报告单列
    cm = CONFIRMED_A_NOTE_RE.search(line)
    if cm:
        return (
            "confirmed",
            f"人工确认签注「{cm.group(1)}」（PubMed pubtype={raw_pubtypes}）",
        )

    # 第 3 步：正式 PubMed A 级 pubtype 直接放行
    if pts_set & FORMAL_A_PUBTYPES:
        return ("pass", "")

    # 第 4 步：无正式 pubtype，仅靠标题关键词、路径、来源或共识线索 -> 列为「待核」
    cues: list[str] = []
    if pts_set & {"consensus statement", "consensus development conference"}:
        cues.append("PubMed 共识类型未附人工签注")
    for kw in (
        "systematic review",
        "systematic literature review",
        "meta-analysis",
        "meta analysis",
        "clinical practice guideline",
        "practice guideline",
        "guidelines",
        "guideline",
        "patient care pathway",
        "care pathway",
        "consensus",
        "position statement",
        "agreement meeting",
    ):
        if kw in title_low:
            cues.append(f"标题含 {kw!r}")
            break
    if "cochrane" in source_low:
        cues.append("来源为 Cochrane")
    if pages_low.startswith("cpg"):
        cues.append(f"指南页码 {rec.get('pages', '')!r}")

    if cues:
        return (
            "pending",
            f"PubMed pubtype={raw_pubtypes} 未标正式系统综述/指南类型，仅凭线索（{'；'.join(cues)}）列为待核",
        )

    # 第 5 步：既无正式 A 级 pubtype 也无任何线索（如普通 Review / 普通 Journal Article）-> 冲突
    return (
        "conflict",
        f"标为 A 级，但 PubMed 类型为 {raw_pubtypes} 且无系统综述、荟萃分析或临床指南标识",
    )


def collect_entry_files(repo_root: Path) -> list[Path]:
    return sorted(
        list((repo_root / "问题").glob("*.md"))
        + list((repo_root / "肌群").glob("*.md"))
        + list((repo_root / "延伸阅读").glob("*.md"))
    )


def audit_repository(
    repo_root: Path,
    records: dict[str, dict],
    query_failures: dict[str, str] | None = None,
) -> dict:
    q_failures = query_failures or {}
    files = collect_entry_files(repo_root)

    anomalies: dict[str, list[dict]] = {
        "scan_errors": [],
        "pubmed_query_failed": [],
        "pubmed_not_found": [],
        "doi_mismatches": [],
        "author_or_year_mismatches": [],
        "retracted_active": [],
        "retracted_acknowledged": [],
        "grade_type_conflicts": [],
        "grade_a_pending_review": [],
        "grade_a_confirmed_notes": [],
        "malformed_ref_lines": [],
        "duplicate_ref_numbers": [],
        "ungraded_refs": [],
        "missing_id_abc": [],
        "official_guidelines_no_pmid": [],
        "missing_grade_format": [],
        "body_number_anomalies": [],
    }

    if not files:
        anomalies["scan_errors"].append({
            "kind": "zero_entries",
            "detail": f"在 {repo_root} 下扫描到 0 篇条目文件（预期包含 问题/*.md、肌群/*.md、延伸阅读/*.md）",
        })

    seen_pmids: set[str] = set()
    totals = {
        "entries": len(files),
        "citations": 0,
        "unique_pmids": 0,
        "paragraphs": 0,
    }

    for fpath in files:
        rel = fpath.relative_to(repo_root).as_posix()
        txt = fpath.read_text(encoding="utf-8")
        fm_m = re.match(r"---\n(.*?)\n---\n", txt, re.S)
        rest = txt[fm_m.end() :] if fm_m else txt

        r_m = re.search(r"^##[ \t]+出处[ \t]*$", rest, re.M)
        if not r_m:
            body = rest
            refs_sec = ""
            anomalies["malformed_ref_lines"].append({
                "file": rel,
                "reason": "条目缺少「## 出处」小节标题",
                "line": "",
            })
        else:
            body = rest[: r_m.start()]
            after_refs_header = rest[r_m.end() :]
            next_h2 = re.search(r"^##[ \t]+", after_refs_header, re.M)
            refs_sec = after_refs_header[: next_h2.start()] if next_h2 else after_refs_header

        ref_map: dict[str, str] = {}
        ref_num_vals: dict[str, list[str]] = {}
        file_citations = 0

        for raw_line in refs_sec.splitlines():
            if not raw_line.strip():
                continue
            m = REF_LINE_RE.match(raw_line)
            if not m:
                if REF_CANDIDATE_RE.match(raw_line):
                    anomalies["malformed_ref_lines"].append({
                        "file": rel,
                        "reason": "出处候选行未能解析（请检查 `- [n] ` 的横杠后空格、数字编号与右方括号后空格）",
                        "line": raw_line.strip(),
                    })
                continue

            num, line = m.group(1), m.group(2).strip()
            file_citations += 1
            totals["citations"] += 1

            if num in ref_map:
                anomalies["duplicate_ref_numbers"].append({
                    "file": rel,
                    "ref": num,
                    "first_line": ref_map[num],
                    "duplicate_line": line,
                })
                ref_num_vals[num].extend(extract_ref_numbers(line))
            else:
                ref_map[num] = line
                ref_num_vals[num] = extract_ref_numbers(line)

            pmids = PMID_RE.findall(line)
            seen_pmids.update(pmids)
            dois_in_line = extract_dois(line)
            g_m = re.search(r"证据等级[：:\s]*\**\s*(A|B|C|D|机构科普|未分级)", line)
            grade = g_m.group(1) if g_m else "缺失"
            confirmed_m = CONFIRMED_A_NOTE_RE.search(line)

            is_explicit_retracted_note = any(k in line for k in ("已撤稿", "不作证据", "撤稿替换"))

            if grade == "缺失":
                anomalies["missing_grade_format"].append({"file": rel, "ref": num, "line": line})
            elif grade == "未分级" or ("视频引用" in line and grade not in ("A", "B", "C", "D", "机构科普")):
                if not is_explicit_retracted_note:
                    anomalies["ungraded_refs"].append({"file": rel, "ref": num, "pmids": pmids, "line": line})

            if not pmids and not dois_in_line and grade in ("A", "B", "C"):
                if is_official_guideline_without_pmid(line):
                    has_url = bool(re.search(r"https?://\S+", line, re.I))
                    anomalies["official_guidelines_no_pmid"].append({
                        "file": rel,
                        "ref": num,
                        "grade": grade,
                        "has_url": has_url,
                        "line": line,
                    })
                    if grade == "A" and confirmed_m:
                        url_note = "已附官网链接" if has_url else "未附链接"
                        anomalies["grade_a_confirmed_notes"].append({
                            "file": rel,
                            "ref": num,
                            "pmid": "无（NICE 官方指南编号）",
                            "tag": confirmed_m.group(1),
                            "reason": f"人工确认签注「{confirmed_m.group(1)}」（NICE 官方指南编号备案，PubMed 未收录 PMID，{url_note}）",
                            "title": line,
                        })
                else:
                    anomalies["missing_id_abc"].append({"file": rel, "ref": num, "grade": grade, "line": line})

            lead_surname, lead_year = extract_leading_surname_and_year(line)

            # 勘误括号里附带的勘误通知 PMID 仍核查真伪与撤稿，但不把勘误通知本身拿来做主文献 A/B 等级比对
            erratum_stripped_line = ERRATUM_PAREN_PMID_RE.sub("", line)
            primary_grade_pmids = set(PMID_RE.findall(erratum_stripped_line))

            for p in pmids:
                if p in q_failures:
                    anomalies["pubmed_query_failed"].append({
                        "file": rel,
                        "ref": num,
                        "pmid": p,
                        "detail": q_failures[p],
                        "line": line,
                    })
                    continue

                rec = records.get(p)
                if _is_confirmed_not_found_record(p, rec):
                    anomalies["pubmed_not_found"].append({
                        "file": rel,
                        "ref": num,
                        "pmid": p,
                        "detail": f"NCBI 确认查无此 PMID（{rec.get('ncbi_error', 'cannot get document summary')}）",
                        "line": line,
                    })
                    continue

                if not _is_valid_positive_record(p, rec):
                    anomalies["pubmed_query_failed"].append({
                        "file": rel,
                        "ref": num,
                        "pmid": p,
                        "detail": "本地未获得经过校验的 PubMed 记录（未确认查询结果）",
                        "line": line,
                    })
                    continue

                pubtypes = [str(pt).lower() for pt in rec.get("pubtype", [])]
                clean_title = re.sub(r"[\u200b-\u200f\ufeff]", "", rec.get("title") or rec.get("booktitle") or "").strip()
                title_low = clean_title.lower()
                source_low = (rec.get("source") or "").strip().lower()

                # 1. 撤稿与关注声明检查
                ref_retract_notes = [
                    f"{rf.get('reftype', '')}: {rf.get('pmid', '')}"
                    for rf in rec.get("references", [])
                    if any(w in (rf.get("reftype") or "").lower() for w in ("retract", "concern", "withdrawn"))
                ]
                if (
                    any(k in pubtypes for k in ("retracted publication", "retraction of publication", "expression of concern"))
                    or ref_retract_notes
                    or "withdrawn:" in title_low
                ):
                    item = {
                        "file": rel,
                        "ref": num,
                        "pmid": p,
                        "pubtype": rec.get("pubtype", []),
                        "notes": ref_retract_notes,
                        "title": clean_title,
                        "line": line,
                    }
                    if is_explicit_retracted_note:
                        anomalies["retracted_acknowledged"].append(item)
                    else:
                        anomalies["retracted_active"].append(item)

                # 2. DOI 一致性检查（仅限单 PMID + 单 DOI）
                if len(pmids) == 1 and len(dois_in_line) == 1:
                    pm_dois = [
                        aid["value"].strip().lower().rstrip(".,;")
                        for aid in rec.get("articleids", [])
                        if aid.get("idtype") == "doi" and aid.get("value")
                    ]
                    if pm_dois and dois_in_line[0] not in pm_dois:
                        anomalies["doi_mismatches"].append({
                            "file": rel,
                            "ref": num,
                            "pmid": p,
                            "line_doi": dois_in_line[0],
                            "pubmed_dois": pm_dois,
                            "line": line,
                        })

                # 3. 首作者姓氏与年份辅助检查（仅限单 PMID 条目，含 booktitle 或 StatPearls 豁免）
                if len(pmids) == 1 and (lead_surname or lead_year):
                    pm_authors = " ".join(a.get("name", "") for a in rec.get("authors", [])).lower()
                    pm_first = (rec.get("sortfirstauthor") or "").lower()
                    is_statpearls = "statpearls" in line.lower() or "statpearls" in source_low or bool(rec.get("booktitle"))
                    if lead_surname and len(lead_surname) >= 3 and pm_authors and not is_statpearls:
                        surname_norm = lead_surname.replace("'", "").replace("-", " ")
                        pm_norm = (pm_first + " " + pm_authors).replace("'", "").replace("-", " ")
                        if surname_norm.split()[0] not in pm_norm:
                            anomalies["author_or_year_mismatches"].append({
                                "file": rel,
                                "ref": num,
                                "pmid": p,
                                "reason": f"条目开头作者姓氏「{lead_surname}」未出现在 PubMed 全体作者名单（首作者：{rec.get('sortfirstauthor', '')}）",
                                "line": line,
                            })
                    if lead_year and not is_statpearls:
                        pm_years = [
                            int(y)
                            for y in re.findall(
                                r"\b(19\d{2}|20\d{2})\b",
                                f"{rec.get('pubdate', '')} {rec.get('epubdate', '')} {rec.get('sortpubdate', '')}",
                            )
                        ]
                        if pm_years and min(abs(lead_year - py) for py in pm_years) > 2:
                            anomalies["author_or_year_mismatches"].append({
                                "file": rel,
                                "ref": num,
                                "pmid": p,
                                "reason": f"条目年份 {lead_year} 与 PubMed 出版日期 {rec.get('pubdate', '')} 相差超过 2 年",
                                "line": line,
                            })

                # 4. 证据等级与 PubMed 文献类型核对（仅针对主文献 PMID，跳过括号内附注的勘误 PMID）
                if p not in primary_grade_pmids:
                    continue

                if grade == "A":
                    a_status, a_reason = classify_grade_a_record(rec, line)
                    if a_status == "conflict":
                        anomalies["grade_type_conflicts"].append({
                            "file": rel,
                            "ref": num,
                            "pmid": p,
                            "grade": grade,
                            "reason": a_reason,
                            "title": clean_title,
                        })
                    elif a_status == "confirmed":
                        anomalies["grade_a_confirmed_notes"].append({
                            "file": rel,
                            "ref": num,
                            "pmid": p,
                            "tag": confirmed_m.group(1) if confirmed_m else "A",
                            "reason": a_reason,
                            "title": clean_title,
                        })
                    elif a_status == "pending":
                        anomalies["grade_a_pending_review"].append({
                            "file": rel,
                            "ref": num,
                            "pmid": p,
                            "reason": a_reason,
                            "title": clean_title,
                        })

                elif grade == "B":
                    has_trial_pubtype = any(
                        k in pubtypes
                        for k in (
                            "randomized controlled trial",
                            "clinical trial",
                            "controlled clinical trial",
                            "pragmatic clinical trial",
                            "equivalence trial",
                        )
                    )
                    non_rct_pubtypes = [
                        pt for pt in pubtypes
                        if pt in (
                            "review",
                            "systematic review",
                            "meta-analysis",
                            "scoping review",
                            "practice guideline",
                            "guideline",
                            "observational study",
                            "case reports",
                            "comment",
                            "editorial",
                            "letter",
                            "consensus development conference",
                            "consensus statement",
                            "clinical trial protocol",
                        )
                    ]
                    has_non_rct_title_or_note = (
                        any(
                            k in title_low
                            for k in (
                                "cross-sectional",
                                "retrospective",
                                "cohort study",
                                "prospective cohort",
                                "case-control",
                                "case report",
                                "case series",
                                "cadaver",
                                "cadaveric",
                                "in vitro",
                                "scoping review",
                                "narrative review",
                                "systematic review",
                                "meta-analysis",
                                "literature review",
                            )
                        )
                        or bool(PROTOCOL_TITLE_RE.search(clean_title))
                        or any(k in line for k in ("横断面", "队列", "病例对照", "尸体", "综述", "单组", "单臂", "观察性"))
                        or bool(rec.get("booktitle"))
                    )
                    if not has_trial_pubtype and (non_rct_pubtypes or has_non_rct_title_or_note):
                        anomalies["grade_type_conflicts"].append({
                            "file": rel,
                            "ref": num,
                            "pmid": p,
                            "grade": grade,
                            "reason": f"标为 B 级（随机对照试验），但文献类型或标题显示为非随机对照研究（pubtype={rec.get('pubtype', [])}）",
                            "title": clean_title,
                        })

        if r_m and file_citations == 0:
            anomalies["malformed_ref_lines"].append({
                "file": rel,
                "reason": "「## 出处」小节内未解析出任何有效出处条目",
                "line": "",
            })

        # 5. 正文统计数字溯源检查（跳过「我们的做法」经验动作剂量与自查免责声明句）
        body_no_ours = re.sub(r"^### 我们的做法[\s\S]*?(?=^## |\Z)", "", body, flags=re.M)
        paras = [p.strip() for p in re.split(r"\n\s*\n", body_no_ours) if p.strip() and not p.strip().startswith("#")]
        for p_idx, para in enumerate(paras, 1):
            totals["paragraphs"] += 1
            if any(
                w in para
                for w in (
                    "日常观察，不是诊断",
                    "功能观察，不是医学诊断",
                    "这只是观察，不是诊断",
                    "不算诊断",
                    "不作为医学诊断",
                    "不是医学诊断",
                )
            ):
                continue
            para_clean = THOUSAND_COMMA_RE.sub("", para)
            stat_nums = STAT_UNIT_RE.findall(para_clean)
            if not stat_nums:
                continue

            cite_groups = re.findall(r"\[(\d+(?:[\s,，、\-–—]+\d+)*)\](?!\()", para_clean)
            cited_ids: set[str] = set()
            group_sizes: set[int] = set()
            for g in cite_groups:
                g_ids: set[str] = set()
                for part in re.split(r"[\s,，、]+", g.strip()):
                    rm = re.fullmatch(r"(\d+)[\-–—](\d+)", part)
                    if rm:
                        for k in range(int(rm.group(1)), int(rm.group(2)) + 1):
                            g_ids.add(str(k))
                    elif part.isdigit():
                        g_ids.add(part)
                if g_ids:
                    group_sizes.add(len(g_ids))
                    cited_ids.update(g_ids)
            if cited_ids:
                group_sizes.add(len(cited_ids))

            if not cited_ids:
                anomalies["body_number_anomalies"].append({
                    "file": rel,
                    "para_idx": p_idx,
                    "kind": "no_citation",
                    "numbers": [v + u for v, u in stat_nums],
                    "cited_refs": [],
                    "text": para,
                })
            else:
                pooled_vals: list[str] = []
                for cid in cited_ids:
                    pooled_vals.extend(ref_num_vals.get(cid, []))
                unmatched: list[str] = []
                for v, u in stat_nums:
                    if number_matches_with_rounding(v, pooled_vals):
                        continue
                    # 兼容正文直接计数并列引用的篇数，如「另有 3 项研究……[7, 8, 9]」
                    u_low = u.lower()
                    is_study_count_unit = (
                        u.startswith("项")
                        or u in ("篇", "个研究")
                        or u_low in ("studies", "trials", "trial", "rcts", "rct")
                    )
                    if is_study_count_unit and "." not in v and int(v) >= 2 and int(v) in group_sizes:
                        continue
                    unmatched.append(v + u)
                if unmatched:
                    anomalies["body_number_anomalies"].append({
                        "file": rel,
                        "para_idx": p_idx,
                        "kind": "number_not_in_cited_refs",
                        "numbers": unmatched,
                        "cited_refs": sorted(cited_ids, key=int),
                        "ref_lines": {cid: ref_map.get(cid, "") for cid in sorted(cited_ids, key=int)},
                        "text": para,
                    })

    if files and totals["citations"] == 0:
        anomalies["scan_errors"].append({
            "kind": "zero_citations",
            "detail": f"共扫描 {len(files)} 篇条目文件，但解析出的有效出处为 0 条",
        })

    totals["unique_pmids"] = len(seen_pmids)
    return {"totals": totals, "anomalies": anomalies}


def count_strict_hard_errors(anomalies: dict[str, list]) -> int:
    return (
        len(anomalies["pubmed_not_found"])
        + len(anomalies["doi_mismatches"])
        + len(anomalies["author_or_year_mismatches"])
        + len(anomalies["retracted_active"])
        + len(anomalies["grade_type_conflicts"])
        + len(anomalies["malformed_ref_lines"])
        + len(anomalies["duplicate_ref_numbers"])
        + len(anomalies["missing_grade_format"])
        + len(anomalies["missing_id_abc"])
        + len(anomalies["body_number_anomalies"])
    )


def format_markdown_report(result: dict, net_meta: dict) -> str:
    t = result["totals"]
    a = result["anomalies"]
    cache_ts = net_meta.get("cache_updated_at") or "本次未使用本地缓存文件"
    q_fail_total = len(net_meta.get("query_failures", {}))
    lines = [
        "# 身体问题索引 · 题录与数字机械核查异常清单",
        "",
        f"- 扫描时间：`{time.strftime('%Y-%m-%d %H:%M:%S %z')}`",
        f"- 语料规模：`{t['entries']}` 篇条目、`{t['citations']}` 条出处、`{t['unique_pmids']}` 个独立 PMID、`{t['paragraphs']}` 个正文段落",
        f"- PubMed 查询：缓存命中 `{net_meta['cache_hit_count']}` 个，本次在线拉取 `{net_meta['fetched_count']}` 个，未完成查询 `{q_fail_total}` 个（HTTP 请求 `{net_meta['http_requests']}` 次，失败/重试 `{net_meta['http_failures']}` 次，网络耗时 `{net_meta['network_seconds']}s`）",
        f"- 本地缓存时间：`{cache_ts}`（**撤稿与关注声明状态仅代表该缓存拉取当日的 PubMed 记录**；排查后续新增撤稿请加 `--refetch` 在线刷新）",
    ]
    if net_meta.get("cache_warnings"):
        for w in net_meta["cache_warnings"]:
            lines.append(f"- 缓存告警：`{w}`")

    lines.extend([
        "",
        "> **重要局限说明：没核什么（过了脚本 != 文献已核实）**",
        "> 1. **未核结论正反、因果分寸与人群外推**：在 20 处人工埋错盲测中，机械核查总检出为 **10/20**，其中**「把文献结论说反」检出为 0/5**；人群外推失当与就医警示遗漏同样必须靠人工通读原文。",
        "> 2. **未核论文全文数字，且同段数字合并后不分单位**：PubMed `esummary` 不含论文正文图表，查不出「出处栏自身抄错原文数字」。脚本以自然段为单位，将该段所引全部出处的「关键数字」合并为无单位数值池，按十进制标准四舍五入（`ROUND_HALF_UP`，如 `66.5` 保留整数只匹配 `67`、不匹配 `66`）核对，并跳过「我们的做法」经验动作剂量。",
        "> 3. **作者姓氏为全体作者子串匹配，且图书章节豁免作者年份**：仅取条目开头首个长度 >= 3 的拉丁姓氏词干，在 PubMed 全体作者表中做去连字符/撇号的子串匹配，含 `booktitle`（如 StatPearls / Bookshelf）或机构署名条目跳过作者与年份比对，查不出作者顺序颠倒或短姓氏撞名。",
        "> 4. **多 PMID 行跳过逐一配对**：同一条出处含多个 PMID 或多个 DOI 时，仅逐个查验 PMID 真伪与撤稿状态，跳过 PMID 与 DOI、作者、年份的一一配对。",
        "> 5. **B 级豁免泛标的临床试验，C / D / 机构科普不核文献类型**：B 级把 PubMed 泛标的 `Clinical Trial` / `Controlled Clinical Trial` 一并豁免，可能放过非随机临床试验；C 级、D 级与机构科普不做 PubMed `pubtype` 核验。",
        "",
        "## 一、分类汇总",
        "",
        "| 检查项 | 条数 | `--strict` 判定 | 说明 |",
        "|---|---:|---|---|",
        f"| 0. 扫描范围异常或 PubMed 查询未完成 | **{len(a['scan_errors']) + len(a['pubmed_query_failed'])}** | 退出码 `2`（任何模式） | 0 篇 / 0 条出处，或 PubMed 接口异常重试耗尽 |",
        f"| 1. PubMed 确认查无记录的 PMID | **{len(a['pubmed_not_found'])}** | 失败（退出码 `1`） | NCBI 明确返回 `cannot get document summary` |",
        f"| 2. DOI 与 PubMed 不匹配 | **{len(a['doi_mismatches'])}** | 失败（退出码 `1`） | 单 PMID + 单 DOI 互不对应 |",
        f"| 3. 首作者姓氏或年份与 PubMed 偏差 | **{len(a['author_or_year_mismatches'])}** | 失败（退出码 `1`） | 疑似串贴其他文献的 PMID |",
        f"| 4. 未声明撤稿却仍在引用的撤稿/关注文献 | **{len(a['retracted_active'])}** | 失败（退出码 `1`） | 需立即核查替换（另有 {len(a['retracted_acknowledged'])} 条已在文内显式声明不作证据） |",
        f"| 5. 文献类型与证据等级明确冲突（A/B 级） | **{len(a['grade_type_conflicts'])}** | 失败（退出码 `1`） | 社论/评论/方案/范围或叙述性综述/普通综述标 A，或非试验标 B |",
        f"| 6. 出处行格式未解析或同篇编号重复 | **{len(a['malformed_ref_lines']) + len(a['duplicate_ref_numbers'])}** | 失败（退出码 `1`） | 未解析候选行 {len(a['malformed_ref_lines'])} 条，重复 `[n]` 编号 {len(a['duplicate_ref_numbers'])} 条 |",
        f"| 7. 缺少等级格式或 A/B/C 级缺 PMID/DOI | **{len(a['missing_grade_format']) + len(a['missing_id_abc'])}** | 失败（退出码 `1`） | 缺等级 {len(a['missing_grade_format'])} 条，缺编号 {len(a['missing_id_abc'])} 条（另有 {len(a['official_guidelines_no_pmid'])} 条凭 NICE 官方指南编号备案） |",
        f"| 8. 正文统计数字未在所引出处找到 | **{len(a['body_number_anomalies'])}** | 失败（退出码 `1`） | 正文百分比/人数/研究数缺角标或与出处关键数字四舍五入后不符 |",
        f"| 9. A 级待核（仅靠关键词/路径/来源/共识线索） | **{len(a['grade_a_pending_review'])}** | 提示（不判失败） | PubMed 未标正式系统综述/指南 `pubtype`，供人工复核 |",
        f"| 10. 人工确认签注放行的 A 级出处 | **{len(a['grade_a_confirmed_notes'])}** | 放行（单列备查） | 显式标注 `A（国际共识）`、`A（学会立场声明）` 或 `A/指南` |",
        f"| 11. 尚未分级的视频引用 | **{len(a['ungraded_refs'])}** | 提示（不判失败） | 待检索原文献补齐题录与证据等级 |",
        "",
    ])

    def section(title: str, items: list, formatter):
        lines.append(f"## {title}（{len(items)} 条）")
        lines.append("")
        if not items:
            lines.append("无。")
            lines.append("")
            return
        for idx, it in enumerate(items, 1):
            lines.append(f"{idx}. {formatter(it)}")
        lines.append("")

    section(
        "二、扫描范围异常与 PubMed 查询失败（未完成项）",
        [{"_k": "scan", **x} for x in a["scan_errors"]] + [{"_k": "qfail", **x} for x in a["pubmed_query_failed"]],
        lambda x: (
            f"**[扫描异常]** {x['detail']}"
            if x["_k"] == "scan"
            else f"**[查询失败 · 未写入负缓存]** `{x['file']}` `[{x['ref']}]` `PMID: {x['pmid']}` — {x['detail']}\n   - 原文：{x['line']}"
        ),
    )
    section(
        "三、PubMed 确认查无记录的 PMID",
        a["pubmed_not_found"],
        lambda x: f"`{x['file']}` `[{x['ref']}]` `PMID: {x['pmid']}` — {x['detail']}\n   - 原文：{x['line']}",
    )
    section(
        "四、DOI 或首作者/年份不匹配",
        a["doi_mismatches"] + a["author_or_year_mismatches"],
        lambda x: (
            f"`{x['file']}` `[{x['ref']}]` `PMID: {x['pmid']}` — 条目 DOI `{x['line_doi']}` != PubMed `{x['pubmed_dois']}`"
            if "line_doi" in x
            else f"`{x['file']}` `[{x['ref']}]` `PMID: {x['pmid']}` — {x['reason']}\n   - 原文：{x['line']}"
        ),
    )
    section(
        "五、撤稿与关注声明核查",
        a["retracted_active"] + [{"_ack": True, **x} for x in a["retracted_acknowledged"]],
        lambda x: (
            f"**[已显式注明不作证据 · 备案]** `{x['file']}` `[{x['ref']}]` `PMID: {x['pmid']}` — PubMed 标记 `{x['notes'] or x['pubtype']}`（`{x['title']}`）"
            if x.get("_ack")
            else f"**[需处理撤稿/关注]** `{x['file']}` `[{x['ref']}]` `PMID: {x['pmid']}` — PubMed 标记 `{x['notes'] or x['pubtype']}`（`{x['title']}`）"
        ),
    )
    section(
        "六、文献类型与证据等级明确冲突",
        a["grade_type_conflicts"],
        lambda x: f"`{x['file']}` `[{x['ref']}]` `PMID: {x['pmid']}` — {x['reason']}\n   - PubMed 标题：{x['title']}",
    )
    section(
        "七、出处格式未解析行与重复编号",
        [{"_k": "mal", **x} for x in a["malformed_ref_lines"]]
        + [{"_k": "dup", **x} for x in a["duplicate_ref_numbers"]],
        lambda x: (
            f"**[未解析出处]** `{x['file']}` — {x['reason']}" + (f"\n   - 原行：{x['line']}" if x["line"] else "")
            if x["_k"] == "mal"
            else f"**[重复编号]** `{x['file']}` 重复出现 `[{x['ref']}]`\n   - 首条：{x['first_line']}\n   - 重复：{x['duplicate_line']}"
        ),
    )
    section(
        "八、缺等级或标 A/B/C 级缺 PMID/DOI 的引用",
        [{"_kind": "fmt", **x} for x in a["missing_grade_format"]]
        + [{"_kind": "id", **x} for x in a["missing_id_abc"]],
        lambda x: (
            f"`{x['file']}` `[{x['ref']}]`（证据等级未标注）— {x['line']}"
            if x["_kind"] == "fmt"
            else f"`{x['file']}` `[{x['ref']}]`（标 `{x['grade']}` 级但缺 PMID 与 DOI）— {x['line']}"
        ),
    )
    section(
        "九、正文统计数字溯源异常",
        a["body_number_anomalies"],
        lambda x: (
            f"`{x['file']}` 第 `{x['para_idx']}` 段 — 数字 `{x['numbers']}` 所在段未标任何引用角标\n   - 段落：{x['text']}"
            if x["kind"] == "no_citation"
            else f"`{x['file']}` 第 `{x['para_idx']}` 段 — 数字 `{x['numbers']}` 未在所引 `[{', '.join(x['cited_refs'])}]` 的关键数字中找到\n   - 段落：{x['text']}"
        ),
    )
    section(
        "十、A 级待核记录（仅凭标题关键词/路径/来源/共识线索，无正式 A 级 pubtype）",
        a["grade_a_pending_review"],
        lambda x: f"`{x['file']}` `[{x['ref']}]` `PMID: {x['pmid']}` — {x['reason']}\n   - PubMed 标题：{x['title']}",
    )
    section(
        "十一、人工确认签注放行的 A 级出处与官方指南无 PMID 备案",
        [{"_k": "conf", **x} for x in a["grade_a_confirmed_notes"]]
        + [
            {"_k": "nice", **x}
            for x in a["official_guidelines_no_pmid"]
            if not CONFIRMED_A_NOTE_RE.search(x["line"])
        ],
        lambda x: (
            f"**[人工确认签注 · `{x['tag']}`]** `{x['file']}` `[{x['ref']}]` `PMID: {x['pmid']}` — {x['reason']}\n   - 标题/原文：{x['title']}"
            if x["_k"] == "conf"
            else (
                f"**[NICE 官方指南编号备案]** `{x['file']}` `[{x['ref']}]`（`{x['grade']}` 级，PubMed 未收录 PMID，"
                + ("已附官网链接" if x.get("has_url") else "未附链接")
                + f"）— {x['line']}"
            )
        ),
    )
    section(
        "十二、尚未分级的视频引用（待搜证核实清单）",
        a["ungraded_refs"],
        lambda x: f"`{x['file']}` `[{x['ref']}]` — {x['line']}",
    )

    return "\n".join(lines)


def build_arg_parser() -> argparse.ArgumentParser:
    epilog = (
        "退出码约定：\n"
        "  0  扫描与查询正常完成（未开 --strict，或已开 --strict 且无硬错误）\n"
        "  1  已开启 --strict，且检出至少 1 条题录、格式、等级冲突或正文数字硬错误\n"
        "  2  执行或扫描未完成：扫描到 0 篇文件 / 0 条有效出处，或存在重试耗尽的 PubMed 查询失败（任何模式下均返回 2）\n\n"
        "--strict 计入失败（退出码 1）的全部硬错误类别：\n"
        "  1. PubMed 确认查无记录的 PMID（cannot get document summary）\n"
        "  2. 单 PMID 与单 DOI 不匹配\n"
        "  3. 单 PMID 首作者姓氏缺失或出版年份相差超过 2 年\n"
        "  4. 未在文内显式声明不作证据却仍在引用的撤稿/关注文献\n"
        "  5. 文献类型与 A/B 证据等级明确冲突（含评论指南的社论、研究/综述方案、范围或叙述性综述、普通综述标 A，或非试验标 B）\n"
        "  6. 条目缺少「## 出处」小节、出处段为空，或以 `- [` / `-[` 开头却未能解析的候选行\n"
        "  7. 同一篇条目内重复的 `[n]` 引用编号\n"
        "  8. 缺少证据等级标注的出处\n"
        "  9. 标为 A/B/C 级却既无 PMID 也无 DOI（且非 NICE NG/CG 官方指南编号备案）的研究\n"
        "  10. 正文统计数字缺引用角标，或按十进制标准四舍五入（ROUND_HALF_UP）后仍未在所引出处关键数字中找到\n\n"
        "--strict 下仅在报告单列提示、不判失败的项目：\n"
        "  - A 级待核记录（无冲突类型，仅凭标题关键词、临床路径、Cochrane 来源、CPG 页码或未签注共识线索识别）\n"
        "  - 人工确认签注放行的 A 级出处（`A（国际共识）`、`A（学会立场声明）`、`A/指南`）\n"
        "  - 尚未分级的视频引用（证据等级：未分级）\n"
        "  - 已显式声明不作证据的撤稿备案与 NICE 官方指南编号无 PMID 备案\n"
    )
    parser = argparse.ArgumentParser(
        description="身体问题索引 · PubMed 题录与统计数字机械核查工具（手动运行，不阻塞构建）",
        epilog=epilog,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--repo", type=Path, default=ROOT, help="仓库根目录路径")
    parser.add_argument("--cache", type=Path, default=DEFAULT_CACHE, help="PubMed esummary 本地缓存路径")
    parser.add_argument("--refetch", action="store_true", help="忽略本地缓存，强制重新向 NCBI PubMed 请求全部 PMID")
    parser.add_argument("--out", type=Path, default=None, help="将给人看的 Markdown 异常清单写入指定文件")
    parser.add_argument("--json", type=Path, default=None, help="将结构化核查结果写入指定 JSON 文件")
    parser.add_argument(
        "--strict",
        action="store_true",
        help=(
            "严格模式：错号、DOI/作者年份不符、未声明撤稿、A/B 等级明确冲突、出处未解析行、重复编号、"
            "缺等级、A/B/C 缺编号、正文数字失配均返回退出码 1；「A 级待核」、人工确认签注与「未分级」仅单列提示不判失败"
        ),
    )
    return parser


def run_cli(
    argv: list[str] | None = None,
    fetcher: Callable[[list[str]], dict] | None = None,
    sleep_fn: Callable[[float], None] = time.sleep,
    stdout_print: bool = True,
) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    repo_root = args.repo.resolve()
    md_files = collect_entry_files(repo_root)
    all_pmids: set[str] = set()
    for fp in md_files:
        for p in PMID_RE.findall(fp.read_text(encoding="utf-8")):
            all_pmids.add(p)

    records, net_meta = load_or_fetch_pubmed(
        all_pmids,
        args.cache.resolve(),
        force_refetch=args.refetch,
        fetcher=fetcher,
        sleep_fn=sleep_fn,
    )
    result = audit_repository(repo_root, records, query_failures=net_meta["query_failures"])
    md_report = format_markdown_report(result, net_meta)

    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(md_report, encoding="utf-8")
    if args.json:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        args.json.write_text(
            json.dumps({"network": net_meta, **result}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )

    if stdout_print:
        print(md_report)

    a = result["anomalies"]
    if a["scan_errors"] or a["pubmed_query_failed"] or net_meta["query_failures"]:
        return 2

    if args.strict:
        return 1 if count_strict_hard_errors(a) > 0 else 0
    return 0


def main() -> int:
    return run_cli()


if __name__ == "__main__":
    sys.exit(main())
