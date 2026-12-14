#!/usr/bin/env python3
"""身体问题索引 · 题录与统计数字机械核查脚本（手动运行，不接入构建门禁）。

核查范围（无需任何密钥，直接调用 NCBI PubMed esummary 公开接口，限速 <= 2.4 次/秒，带本地缓存）：
1. PMID 是否真实存在于 PubMed；
2. 单条 PMID 与单条 DOI 是否在 PubMed 记录中一致（无 DOI 时辅助核对首作者姓氏与年份）；
3. PubMed 是否标记撤稿（Retracted Publication / Retraction）或关注声明（Expression of Concern / Withdrawn）；
4. 文献类型（pubtype / 标题 / 指南页码前缀）与条目所标证据等级（A / B / C / D / 机构科普）是否冲突，以及是否存在未分级引用或缺号研究；
5. 正文中的样本量、百分比、纳入研究数等统计数字能否在该段所引的「出处」关键数字中找到（支持千分位逗号归一与标准四舍五入容差）。

【重要局限说明：过了本脚本 != 文献已核实】
在 20 处人工埋错漏报盲测（错 PMID、等级抬高、数字改动、结论说反各 5 处）中，机械核查基线总检出为 10/20，其中「结论说反」检出为 0/5。
本脚本查不了以下问题，必须由人工对照文献摘要与全文逐篇审读：
- 查不出「结论说反或因果夸大」：若正文把「与疼痛无关」「不优于普通运动」反写成阳性或因果结论，只要 PMID 与数字未改，本脚本完全无法检出（0/5）；
- 查不出「人群外推与临床分寸失当」：例如把运动员或尸体标本结论外推成普通人必然规律，或遗漏就医警示条件；
- 查不出「出处栏自身摘抄错原文数字」：PubMed esummary 不含论文正文图表，脚本只能核对「正文数字」与「出处栏关键数字」是否自洽，不能代替核对原文全文；
- 查不出非 PubMed 收录文献（如早期技术报告、教材章节、地区期刊、临床指南网页）的原文细节。
"""
from __future__ import annotations

import argparse
import glob
import json
import math
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CACHE = ROOT / ".vitepress" / "cache" / "pubmed-esummary-cache.json"
USER_AGENT = "body-asymmetry-guide-citation-checker/1.0"
BATCH_SIZE = 150
RATE_SLEEP_SECONDS = 0.42  # <= 2.38 req/s，遵守 NCBI 无 API key 3 req/s 上限


def load_or_fetch_pubmed(pmids: set[str], cache_path: Path, force_refetch: bool = False) -> tuple[dict[str, dict], dict]:
    cached_records: dict[str, dict] = {}
    meta = {
        "cache_path": str(cache_path),
        "cache_hit_count": 0,
        "fetched_count": 0,
        "http_requests": 0,
        "http_failures": 0,
        "network_seconds": 0.0,
    }
    if cache_path.exists() and not force_refetch:
        try:
            raw = json.loads(cache_path.read_text(encoding="utf-8"))
            if isinstance(raw.get("records"), dict):
                cached_records = raw["records"]
        except Exception:
            cached_records = {}

    missing = sorted(pmids) if force_refetch else sorted(p for p in pmids if p not in cached_records or "error" in cached_records.get(p, {}))
    meta["cache_hit_count"] = len(pmids) - len(missing)

    if missing:
        t0 = time.perf_counter()
        for i in range(0, len(missing), BATCH_SIZE):
            chunk = missing[i : i + BATCH_SIZE]
            if i > 0:
                time.sleep(RATE_SLEEP_SECONDS)
            url = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi"
            data = urllib.parse.urlencode({
                "db": "pubmed",
                "retmode": "json",
                "id": ",".join(chunk),
            }).encode("utf-8")
            req = urllib.request.Request(url, data=data, headers={"User-Agent": USER_AGENT})
            ok = False
            for attempt in range(3):
                meta["http_requests"] += 1
                try:
                    with urllib.request.urlopen(req, timeout=25) as resp:
                        payload = json.loads(resp.read().decode("utf-8"))
                    res_obj = payload.get("result", {})
                    for pid in chunk:
                        if pid in res_obj and isinstance(res_obj[pid], dict):
                            cached_records[pid] = res_obj[pid]
                        else:
                            cached_records[pid] = {"not_found": True}
                    ok = True
                    break
                except Exception as exc:
                    meta["http_failures"] += 1
                    if attempt < 2:
                        time.sleep(0.9 * (attempt + 1))
                    else:
                        for pid in chunk:
                            cached_records[pid] = {"error": f"http_failed: {exc}"}
            if ok:
                meta["fetched_count"] += len(chunk)

        meta["network_seconds"] = round(time.perf_counter() - t0, 3)
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        cache_obj = {
            "updated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "total_cached_pmids": len(cached_records),
            "records": cached_records,
        }
        cache_path.write_text(json.dumps(cache_obj, ensure_ascii=False, indent=1), encoding="utf-8")

    return cached_records, meta


def extract_ref_numbers(text: str) -> list[float]:
    """提取出处关键数字中的数值（先去千分位逗号，并剥离 PMID / DOI / URL / 年份题录头，避免年份 2024 误配正文人数 20）。"""
    # 优先截取「关键数字」之后的部分；若无「关键数字」字样则剥离 PMID/DOI/URL 后再提取
    m = re.search(r"关键数字(?:与结论)?[：:]\s*(.*)$", text)
    target = m.group(1) if m else text
    target = re.sub(r"https?://\S+", " ", target)
    target = re.sub(r"doi:\s*\S+", " ", target, flags=re.I)
    target = re.sub(r"PMID:\s*\d+", " ", target, flags=re.I)
    target = re.sub(r"(?<=\d),(?=\d{3}\b)", "", target)
    vals: list[float] = []
    for nm in re.findall(r"(?<![A-Za-z0-9.\-])\d+(?:\.\d+)?", target):
        try:
            vals.append(float(nm))
        except ValueError:
            pass
    # 常见口语分数对应百分比/小数（如「约 1/3」-> 33.33, 0.33）
    if "1/3" in target:
        vals.extend([33.3, 33.33, 0.33])
    if "1/2" in target:
        vals.extend([50.0, 0.5])
    if "2/3" in target:
        vals.extend([66.7, 66.67, 0.67])
    return vals


def number_matches_with_rounding(body_num_str: str, ref_values: list[float]) -> bool:
    """支持精确匹配与标准四舍五入容差匹配（例如出处 66.66% 在正文写作『约 67%』时，容差 <= 0.5 * 10^-0 = 0.5）。"""
    try:
        bval = float(body_num_str)
    except ValueError:
        return False
    decimals = len(body_num_str.split(".")[1]) if "." in body_num_str else 0
    tol = 0.5 * (10 ** (-decimals)) + 1e-9
    for rval in ref_values:
        if math.isclose(bval, rval, rel_tol=0.0, abs_tol=1e-9):
            return True
        if abs(rval - bval) <= tol:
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
    clean = re.sub(r"^`?\[\d+\]`?\s*", "", line).strip()
    clean = clean.lstrip("*")
    # 跳过机构名或教材网站名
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


def audit_repository(repo_root: Path, records: dict[str, dict]) -> dict:
    files = sorted(
        list((repo_root / "问题").glob("*.md"))
        + list((repo_root / "肌群").glob("*.md"))
        + list((repo_root / "延伸阅读").glob("*.md"))
    )

    anomalies = {
        "pubmed_not_found": [],
        "doi_mismatches": [],
        "author_or_year_mismatches": [],
        "retracted_active": [],
        "retracted_acknowledged": [],
        "grade_type_conflicts": [],
        "consensus_boundary_notes": [],
        "ungraded_refs": [],
        "missing_id_abc": [],
        "official_guidelines_no_pmid": [],
        "missing_grade_format": [],
        "body_number_anomalies": [],
    }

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
        r_m = re.search(r"^## 出处[ \t]*$", rest, re.M)
        body = rest[: r_m.start()] if r_m else rest
        tail = rest[r_m.start() :] if r_m else ""
        v_m = re.search(r"^## 对应视频[ \t]*$", tail, re.M)
        refs_sec = tail[: v_m.start()] if v_m else tail

        ref_map: dict[str, str] = {}
        ref_num_vals: dict[str, list[float]] = {}

        for m in re.finditer(r"^- `?\s*\[(\d+)\]`?\s+(.*)$", refs_sec, re.M):
            num, line = m.group(1), m.group(2).strip()
            totals["citations"] += 1
            ref_map[num] = line
            ref_num_vals[num] = extract_ref_numbers(line)

            pmids = re.findall(r"PMID:\s*(\d+)", line, re.I)
            seen_pmids.update(pmids)
            dois_in_line = extract_dois(line)
            g_m = re.search(r"证据等级[：:\s]*\**\s*(A|B|C|D|机构科普|未分级)", line)
            grade = g_m.group(1) if g_m else "缺失"

            is_explicit_retracted_note = any(k in line for k in ("已撤稿", "不作证据", "撤稿替换"))

            if grade == "缺失":
                anomalies["missing_grade_format"].append({"file": rel, "ref": num, "line": line})
            elif grade == "未分级" or ("视频引用" in line and grade not in ("A", "B", "C", "D", "机构科普")):
                if not is_explicit_retracted_note:
                    anomalies["ungraded_refs"].append({"file": rel, "ref": num, "pmids": pmids, "line": line})

            if not pmids and not dois_in_line and grade in ("A", "B", "C"):
                if is_official_guideline_without_pmid(line):
                    anomalies["official_guidelines_no_pmid"].append({"file": rel, "ref": num, "grade": grade, "line": line})
                else:
                    anomalies["missing_id_abc"].append({"file": rel, "ref": num, "grade": grade, "line": line})

            lead_surname, lead_year = extract_leading_surname_and_year(line)

            for p in pmids:
                rec = records.get(p)
                if not rec or rec.get("not_found") or "error" in rec or "uid" not in rec:
                    anomalies["pubmed_not_found"].append({
                        "file": rel, "ref": num, "pmid": p,
                        "detail": rec.get("error", "PubMed 未查到该 PMID") if isinstance(rec, dict) else "未查到",
                        "line": line,
                    })
                    continue

                pubtypes = [pt.lower() for pt in rec.get("pubtype", [])]
                clean_title = re.sub(r"[\u200b-\u200f\ufeff]", "", rec.get("title") or rec.get("booktitle") or "").strip()
                title_low = clean_title.lower()
                pages_low = (rec.get("pages") or "").strip().lower()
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
                        "file": rel, "ref": num, "pmid": p,
                        "pubtype": rec.get("pubtype", []),
                        "notes": ref_retract_notes,
                        "title": clean_title,
                        "line": line,
                    }
                    if is_explicit_retracted_note:
                        anomalies["retracted_acknowledged"].append(item)
                    else:
                        anomalies["retracted_active"].append(item)

                # 2. DOI 一致性检查（单 PMID + 单 DOI）
                if len(pmids) == 1 and len(dois_in_line) == 1:
                    pm_dois = [
                        aid["value"].strip().lower().rstrip(".,;")
                        for aid in rec.get("articleids", [])
                        if aid.get("idtype") == "doi" and aid.get("value")
                    ]
                    if pm_dois and dois_in_line[0] not in pm_dois:
                        anomalies["doi_mismatches"].append({
                            "file": rel, "ref": num, "pmid": p,
                            "line_doi": dois_in_line[0], "pubmed_dois": pm_dois,
                            "line": line,
                        })

                # 3. 首作者姓氏与年份一致性辅助检查（仅在单 PMID 条目上核对，防无 DOI 条目串号）
                if len(pmids) == 1 and (lead_surname or lead_year):
                    pm_authors = " ".join(a.get("name", "") for a in rec.get("authors", [])).lower()
                    pm_first = (rec.get("sortfirstauthor") or "").lower()
                    is_statpearls = "statpearls" in line.lower() or "statpearls" in source_low or bool(rec.get("booktitle"))
                    if lead_surname and len(lead_surname) >= 3 and pm_authors and not is_statpearls:
                        surname_norm = lead_surname.replace("'", "").replace("-", " ")
                        pm_norm = (pm_first + " " + pm_authors).replace("'", "").replace("-", " ")
                        if surname_norm.split()[0] not in pm_norm:
                            anomalies["author_or_year_mismatches"].append({
                                "file": rel, "ref": num, "pmid": p,
                                "reason": f"条目首作者「{lead_surname}」未出现在 PubMed 作者表（首作者：{rec.get('sortfirstauthor', '')}）",
                                "line": line,
                            })
                    if lead_year and not is_statpearls:
                        pm_years = [
                            int(y)
                            for y in re.findall(r"\b(19\d{2}|20\d{2})\b", f"{rec.get('pubdate','')} {rec.get('epubdate','')} {rec.get('sortpubdate','')}")
                        ]
                        if pm_years and min(abs(lead_year - py) for py in pm_years) > 2:
                            anomalies["author_or_year_mismatches"].append({
                                "file": rel, "ref": num, "pmid": p,
                                "reason": f"条目年份 {lead_year} 与 PubMed 出版日期 {rec.get('pubdate', '')} 相差超过 2 年",
                                "line": line,
                            })

                # 4. 证据等级与 PubMed 文献类型冲突检查（修复 JOSPT CPG 与国际共识误报，同时收紧裸 Review 假 A 级与非试验假 B 级）
                if grade == "A":
                    is_scoping = "scoping review" in title_low or "scoping review" in pubtypes or "范围综述" in line
                    is_narrative = "narrative review" in title_low or "叙述性综述" in line
                    is_consensus_only = (
                        any(k in pubtypes for k in ("consensus statement", "consensus development conference"))
                        or "agreement meeting" in title_low
                        or "consensus" in title_low
                    ) and not any(k in pubtypes for k in ("systematic review", "meta-analysis", "practice guideline", "guideline"))
                    is_sys_or_guideline = (
                        any(k in pubtypes for k in ("systematic review", "meta-analysis", "network meta-analysis", "practice guideline", "guideline"))
                        or any(k in title_low for k in (
                            "systematic review", "meta-analysis", "meta analysis",
                            "clinical practice guideline", "practice guideline", "guideline",
                            "patient care pathway", "care pathway",
                        ))
                        or "cochrane" in source_low
                        or pages_low.startswith("cpg")
                    )

                    if is_scoping:
                        anomalies["grade_type_conflicts"].append({
                            "file": rel, "ref": num, "pmid": p, "grade": grade,
                            "reason": f"范围综述（Scoping Review）按库内规则应定 D 级，当前标为 A 级（pubtype={rec.get('pubtype', [])}）",
                            "title": clean_title,
                        })
                    elif is_narrative:
                        anomalies["grade_type_conflicts"].append({
                            "file": rel, "ref": num, "pmid": p, "grade": grade,
                            "reason": f"叙述性综述（Narrative Review）按库内规则应定 D 级，当前标为 A 级（pubtype={rec.get('pubtype', [])}）",
                            "title": clean_title,
                        })
                    elif is_consensus_only and not is_sys_or_guideline:
                        # 已按库内规则显式标明「A（国际共识 / 学会共识）」的属于已确认归类，仅对未注明的共识声明提示人工确认
                        if not any(k in line for k in ("国际共识", "学会共识")):
                            anomalies["consensus_boundary_notes"].append({
                                "file": rel, "ref": num, "pmid": p, "grade": grade,
                                "reason": f"专家共识声明（pubtype={rec.get('pubtype', [])}），请人工确认注明 A（国际共识）还是归为 D",
                                "title": clean_title,
                            })
                    elif not is_sys_or_guideline:
                        anomalies["grade_type_conflicts"].append({
                            "file": rel, "ref": num, "pmid": p, "grade": grade,
                            "reason": f"标为 A 级，但 PubMed 未显示系统综述/荟萃分析/临床指南标识（pubtype={rec.get('pubtype', [])}, pages={rec.get('pages', '')}）",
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
                        or any(k in line for k in ("横断面", "队列", "病例对照", "尸体", "综述", "单组", "单臂", "观察性"))
                        or bool(rec.get("booktitle"))
                    )
                    if not has_trial_pubtype and (non_rct_pubtypes or has_non_rct_title_or_note):
                        anomalies["grade_type_conflicts"].append({
                            "file": rel, "ref": num, "pmid": p, "grade": grade,
                            "reason": f"标为 B 级（随机对照试验），但文献类型或标题显示为非随机对照研究（pubtype={rec.get('pubtype', [])}）",
                            "title": clean_title,
                        })

        # 5. 正文统计数字溯源检查（跳过「我们的做法」经验动作剂量与自查免责声明句）
        body_no_ours = re.sub(r"^### 我们的做法[\s\S]*?(?=^## |\Z)", "", body, flags=re.M)
        paras = [p.strip() for p in re.split(r"\n\s*\n", body_no_ours) if p.strip() and not p.strip().startswith("#")]
        for p_idx, para in enumerate(paras, 1):
            totals["paragraphs"] += 1
            if any(w in para for w in ("日常观察，不是诊断", "功能观察，不是医学诊断", "这只是观察，不是诊断", "不算诊断", "不作为医学诊断", "不是医学诊断")):
                continue
            para_clean = re.sub(r"(?<=\d),(?=\d{3}\b)", "", para)
            stat_nums = re.findall(r"(?<![A-Za-z0-9.\-])(\d+(?:\.\d+)?)\s*(%|人|名|例|项研究|项试验|项调查|项随机|篇|份肩部临床实践指南|份临床指南)", para_clean)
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
                    "file": rel, "para_idx": p_idx,
                    "kind": "no_citation",
                    "numbers": [v + u for v, u in stat_nums],
                    "cited_refs": [],
                    "text": para,
                })
            else:
                pooled_vals: list[float] = []
                for cid in cited_ids:
                    pooled_vals.extend(ref_num_vals.get(cid, []))
                unmatched: list[str] = []
                for v, u in stat_nums:
                    if number_matches_with_rounding(v, pooled_vals):
                        continue
                    # 兼容正文直接计数并列引用的篇数，如「另有 3 项研究……[7, 8, 9]」
                    if (
                        u in ("项研究", "项试验", "项调查", "项随机", "篇")
                        and "." not in v
                        and int(v) >= 2
                        and int(v) in group_sizes
                    ):
                        continue
                    unmatched.append(v + u)
                if unmatched:
                    anomalies["body_number_anomalies"].append({
                        "file": rel, "para_idx": p_idx,
                        "kind": "number_not_in_cited_refs",
                        "numbers": unmatched,
                        "cited_refs": sorted(cited_ids, key=int),
                        "ref_lines": {cid: ref_map.get(cid, "") for cid in sorted(cited_ids, key=int)},
                        "text": para,
                    })

    totals["unique_pmids"] = len(seen_pmids)
    return {"totals": totals, "anomalies": anomalies}


def format_markdown_report(result: dict, net_meta: dict) -> str:
    t = result["totals"]
    a = result["anomalies"]
    lines = [
        "# 身体问题索引 · 题录与数字机械核查异常清单",
        "",
        f"- 扫描时间：`{time.strftime('%Y-%m-%d %H:%M:%S %z')}`",
        f"- 语料规模：`{t['entries']}` 篇条目、`{t['citations']}` 条出处、`{t['unique_pmids']}` 个独立 PMID、`{t['paragraphs']}` 个正文段落",
        f"- PubMed 查询：缓存命中 `{net_meta['cache_hit_count']}` 个，本次在线拉取 `{net_meta['fetched_count']}` 个（HTTP 请求 `{net_meta['http_requests']}` 次，失败 `{net_meta['http_failures']}` 次，网络耗时 `{net_meta['network_seconds']}s`）",
        "",
        "> **重要局限说明（过了脚本不等于核实完毕）**",
        "> 1. 在 20 处埋错漏报实测中，机械规则总检出为 **10/20**，其中**「把文献结论说反」检出为 0/5**。",
        "> 2. 本脚本只查 PMID 真伪、DOI/作者年份一致性、PubMed 撤稿标记、文献类型与证据等级表面冲突，以及正文统计数字与出处栏关键数字是否对应（含标准四舍五入容差）。",
        "> 3. 本脚本**查不出**正文是否扭曲研究结论、是否夸大因果、临床分寸与就医提示是否得当，也查不出出处栏关键数字是否抄错论文全文。所有条目仍须人工对照文献核读结论与分寸。",
        "",
        "## 一、分类汇总",
        "",
        "| 检查项 | 异常条数 | 说明 |",
        "|---|---:|---|",
        f"| 1. PubMed 未查到的 PMID | **{len(a['pubmed_not_found'])}** | 疑似错号、越界号或网络失败 |",
        f"| 2. DOI 与 PubMed 不一致 | **{len(a['doi_mismatches'])}** | 单 PMID + 单 DOI 互不对应 |",
        f"| 3. 首作者或年份与 PubMed 偏差 | **{len(a['author_or_year_mismatches'])}** | 疑似串贴其他文献的 PMID |",
        f"| 4. 未声明撤稿却仍在引用的撤稿/关注文献 | **{len(a['retracted_active'])}** | 需立即核查替换（另有 {len(a['retracted_acknowledged'])} 条已在文内显式注明撤稿不作证据） |",
        f"| 5. 文献类型与证据等级冲突（A/B 级） | **{len(a['grade_type_conflicts'])}** | 范围综述、叙述性综述或普通评论标为 A，或非试验标为 B |",
        f"| 6. 国际共识声明等级边界提示 | **{len(a['consensus_boundary_notes'])}** | Consensus Statement，供人工确认归 A 或 D |",
        f"| 7. 缺少等级格式的出处 | **{len(a['missing_grade_format'])}** | 未写出 A/B/C/D/机构科普/未分级 |",
        f"| 8. 标为 A/B/C 级却无 PMID 与 DOI 的研究 | **{len(a['missing_id_abc'])}** | 需补齐唯一题录编号（另有 {len(a['official_guidelines_no_pmid'])} 条 NICE 官方指南附官网链接备案） |",
        f"| 9. 尚未分级的视频引用 | **{len(a['ungraded_refs'])}** | 待检索原文献补齐题录与证据等级 |",
        f"| 10. 正文统计数字未在所引出处找到 | **{len(a['body_number_anomalies'])}** | 正文百分比/人数/研究数缺角标或与出处关键数字不符 |",
        "",
    ]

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
        "二、PubMed 未查到的 PMID",
        a["pubmed_not_found"],
        lambda x: f"`{x['file']}` `[{x['ref']}]` `PMID: {x['pmid']}` — {x['detail']}\n   - 原文：{x['line']}",
    )
    section(
        "三、DOI 或首作者/年份不匹配",
        a["doi_mismatches"] + a["author_or_year_mismatches"],
        lambda x: (
            f"`{x['file']}` `[{x['ref']}]` `PMID: {x['pmid']}` — 条目 DOI `{x['line_doi']}` != PubMed `{x['pubmed_dois']}`"
            if "line_doi" in x
            else f"`{x['file']}` `[{x['ref']}]` `PMID: {x['pmid']}` — {x['reason']}\n   - 原文：{x['line']}"
        ),
    )
    section(
        "四、撤稿与关注声明核查",
        a["retracted_active"] + [{"_ack": True, **x} for x in a["retracted_acknowledged"]],
        lambda x: (
            f"**[已显式注明不作证据 · 备案]** `{x['file']}` `[{x['ref']}]` `PMID: {x['pmid']}` — PubMed 标记 `{x['notes'] or x['pubtype']}`（`{x['title']}`）"
            if x.get("_ack")
            else f"**[需处理撤稿/关注]** `{x['file']}` `[{x['ref']}]` `PMID: {x['pmid']}` — PubMed 标记 `{x['notes'] or x['pubtype']}`（`{x['title']}`）"
        ),
    )
    section(
        "五、文献类型与证据等级冲突",
        a["grade_type_conflicts"],
        lambda x: f"`{x['file']}` `[{x['ref']}]` `PMID: {x['pmid']}` — {x['reason']}\n   - PubMed 标题：{x['title']}",
    )
    section(
        "六、共识声明边界与官方指南无 PMID 备案",
        [{"_kind": "consensus", **x} for x in a["consensus_boundary_notes"]]
        + [{"_kind": "guideline", **x} for x in a["official_guidelines_no_pmid"]],
        lambda x: (
            f"`{x['file']}` `[{x['ref']}]` `PMID: {x['pmid']}` — {x['reason']}（`{x['title']}`）"
            if x["_kind"] == "consensus"
            else f"`{x['file']}` `[{x['ref']}]`（{x['grade']} 级官方指南，附官网地址无 PMID）— {x['line']}"
        ),
    )
    section(
        "七、缺等级或标 A/B/C 级缺 PMID/DOI 的引用",
        [{"_kind": "fmt", **x} for x in a["missing_grade_format"]]
        + [{"_kind": "id", **x} for x in a["missing_id_abc"]],
        lambda x: (
            f"`{x['file']}` `[{x['ref']}]`（证据等级未标注）— {x['line']}"
            if x["_kind"] == "fmt"
            else f"`{x['file']}` `[{x['ref']}]`（标 `{x['grade']}` 级但缺 PMID 与 DOI）— {x['line']}"
        ),
    )
    section(
        "八、尚未分级的视频引用（待搜证核实清单）",
        a["ungraded_refs"],
        lambda x: f"`{x['file']}` `[{x['ref']}]` — {x['line']}",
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

    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description="身体问题索引 · PubMed 题录与统计数字机械核查工具（手动运行，不阻塞构建）")
    parser.add_argument("--repo", type=Path, default=ROOT, help="仓库根目录路径")
    parser.add_argument("--cache", type=Path, default=DEFAULT_CACHE, help="PubMed esummary 本地缓存路径")
    parser.add_argument("--refetch", action="store_true", help="忽略本地缓存，强制重新向 NCBI PubMed 请求全部 PMID")
    parser.add_argument("--out", type=Path, default=None, help="将给人看的 Markdown 异常清单写入指定文件")
    parser.add_argument("--json", type=Path, default=None, help="将结构化核查结果写入指定 JSON 文件")
    parser.add_argument("--strict", action="store_true", help="若存在硬性题录错误（错号/DOI不符/未声明撤稿/等级冲突/数字失配）则返回非零退出码")
    args = parser.parse_args()

    repo_root = args.repo.resolve()
    md_files = sorted(
        list((repo_root / "问题").glob("*.md"))
        + list((repo_root / "肌群").glob("*.md"))
        + list((repo_root / "延伸阅读").glob("*.md"))
    )
    all_pmids: set[str] = set()
    for fp in md_files:
        for p in re.findall(r"PMID:\s*(\d+)", fp.read_text(encoding="utf-8"), re.I):
            all_pmids.add(p)

    records, net_meta = load_or_fetch_pubmed(all_pmids, args.cache.resolve(), force_refetch=args.refetch)
    result = audit_repository(repo_root, records)
    md_report = format_markdown_report(result, net_meta)

    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(md_report, encoding="utf-8")
    if args.json:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        args.json.write_text(json.dumps({"network": net_meta, **result}, ensure_ascii=False, indent=2), encoding="utf-8")

    print(md_report)

    if args.strict:
        a = result["anomalies"]
        hard_count = (
            len(a["pubmed_not_found"])
            + len(a["doi_mismatches"])
            + len(a["author_or_year_mismatches"])
            + len(a["retracted_active"])
            + len(a["grade_type_conflicts"])
            + len(a["missing_grade_format"])
            + len(a["missing_id_abc"])
            + len(a["body_number_anomalies"])
        )
        return 1 if hard_count > 0 else 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
