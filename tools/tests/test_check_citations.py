#!/usr/bin/env python3
"""check-citations.py 离线单元测试（全程禁止联网，使用假响应与本地临时目录）。"""
from __future__ import annotations

import importlib.util
import io
import json
import shutil
import tempfile
import unittest
import urllib.request
from contextlib import redirect_stderr
from pathlib import Path
from unittest.mock import patch

TOOLS_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = TOOLS_DIR.parent
SCRIPT_PATH = TOOLS_DIR / "check-citations.py"
TMP_BASE = REPO_ROOT / ".vitepress" / "cache" / "_unit_test_tmp"

_SPEC = importlib.util.spec_from_file_location("check_citations", SCRIPT_PATH)
assert _SPEC and _SPEC.loader
cc = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(cc)


def make_pubmed_record(
    uid: str,
    *,
    title: str = "Clinical Practice Guideline for Shoulder Pain.",
    pubtype: list[str] | None = None,
    doi: str = "10.1000/test.1",
    first_author: str = "Smith J",
    pubdate: str = "2023 Jan",
    source: str = "J Test Med",
    pages: str = "10-20",
    booktitle: str = "",
) -> dict:
    return {
        "uid": uid,
        "pubdate": pubdate,
        "epubdate": pubdate,
        "sortpubdate": "2023/01/01 00:00",
        "source": source,
        "authors": [{"name": first_author, "authtype": "Author"}],
        "sortfirstauthor": first_author,
        "title": title,
        "pages": pages,
        "pubtype": pubtype if pubtype is not None else ["Journal Article", "Practice Guideline"],
        "articleids": [
            {"idtype": "pubmed", "value": uid},
            {"idtype": "doi", "value": doi},
        ],
        "references": [],
        "booktitle": booktitle,
    }


class CheckCitationsOfflineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        TMP_BASE.mkdir(parents=True, exist_ok=True)

    @classmethod
    def tearDownClass(cls) -> None:
        if TMP_BASE.exists():
            shutil.rmtree(TMP_BASE, ignore_errors=True)

    def setUp(self) -> None:
        self._tmp_ctx = tempfile.TemporaryDirectory(dir=TMP_BASE)
        self.tmp = Path(self._tmp_ctx.name)
        self._net_guard = patch.object(
            urllib.request,
            "urlopen",
            side_effect=AssertionError("离线单元测试禁止发起真实网络请求"),
        )
        self._net_guard.start()

    def tearDown(self) -> None:
        self._net_guard.stop()
        self._tmp_ctx.cleanup()

    def _write_entry(self, rel_path: str, content: str) -> Path:
        fp = self.tmp / rel_path
        fp.parent.mkdir(parents=True, exist_ok=True)
        fp.write_text(content, encoding="utf-8")
        return fp

    # ------------------------------------------------------------------
    # 必须改 1：PubMed 返回异常或漏项绝不记成 not_found，次轮无需 --refetch 自动恢复；
    #          旧缓存中未确认的 not_found 自动重查；确认无记录才记 not_found_confirmed。
    # ------------------------------------------------------------------
    def test_must_fix_1_empty_response_then_normal_recovers_without_refetch(self) -> None:
        cache_path = self.tmp / "cache.json"
        out_json = self.tmp / "report.json"
        self._write_entry(
            "问题/P01_test.md",
            "---\ntitle: 测试\n---\n\n正文引用[1]。\n\n## 出处\n\n"
            "- [1] Smith J 等. 2023. doi:10.1000/test.1. PMID: 12345678. 证据等级：A。关键数字：无。\n",
        )

        # 首轮：PubMed 返回空 result（无记录返回）
        calls_round1 = 0

        def empty_fetcher(chunk: list[str]) -> dict:
            nonlocal calls_round1
            calls_round1 += 1
            return {"result": {"uids": []}}

        rc1 = cc.run_cli(
            ["--repo", str(self.tmp), "--cache", str(cache_path), "--strict", "--json", str(out_json)],
            fetcher=empty_fetcher,
            sleep_fn=lambda _: None,
            stdout_print=False,
        )
        self.assertEqual(rc1, 2, "查询未完成应返回独立执行错误退出码 2")
        self.assertEqual(calls_round1, 3, "异常/空响应应自动重试 3 次")
        data1 = json.loads(out_json.read_text(encoding="utf-8"))
        self.assertEqual(len(data1["anomalies"]["pubmed_not_found"]), 0, "空响应绝不能记成查无记录")
        self.assertEqual(len(data1["anomalies"]["pubmed_query_failed"]), 1, "重试耗尽应单列为查询失败")

        # 次轮：不传 --refetch，接口恢复正常后应自动重查并恢复通过
        def normal_fetcher(chunk: list[str]) -> dict:
            return {
                "result": {
                    "uids": list(chunk),
                    **{pid: make_pubmed_record(pid) for pid in chunk},
                }
            }

        rc2 = cc.run_cli(
            ["--repo", str(self.tmp), "--cache", str(cache_path), "--strict", "--json", str(out_json)],
            fetcher=normal_fetcher,
            sleep_fn=lambda _: None,
            stdout_print=False,
        )
        self.assertEqual(rc2, 0, "接口恢复后无需 --refetch 即可自动恢复并通过")
        data2 = json.loads(out_json.read_text(encoding="utf-8"))
        self.assertEqual(len(data2["anomalies"]["pubmed_query_failed"]), 0)
        self.assertEqual(len(data2["anomalies"]["pubmed_not_found"]), 0)

    def test_must_fix_1_top_level_error_partial_uid_and_legacy_unconfirmed_cache(self) -> None:
        cache_path = self.tmp / "cache.json"
        out_json = self.tmp / "report.json"

        # 预置旧版未确认的 {"not_found": True} 负缓存
        cache_path.write_text(
            json.dumps({
                "updated_at": "2026-12-01T00:00:00+0800",
                "records": {
                    "11111111": {"not_found": True},
                },
            }),
            encoding="utf-8",
        )
        self._write_entry(
            "问题/P02_test.md",
            "---\ntitle: 测试\n---\n\n正文[1, 2]。\n\n## 出处\n\n"
            "- [1] Smith J 等. 2023. doi:10.1000/a. PMID: 11111111. 证据等级：A。关键数字：无。\n"
            "- [2] Smith J 等. 2023. doi:10.1000/b. PMID: 22222222. 证据等级：A。关键数字：无。\n",
        )

        # 第 1 次请求顶层 error；第 2 次请求只返回 11111111 漏掉 22222222；第 3 次补齐 22222222
        attempt_chunks: list[list[str]] = []

        def staged_fetcher(chunk: list[str]) -> dict:
            attempt_chunks.append(list(chunk))
            idx = len(attempt_chunks)
            if idx == 1:
                return {"error": "API rate limit exceeded"}
            if idx == 2:
                return {
                    "result": {
                        "uids": ["11111111"],
                        "11111111": make_pubmed_record("11111111", doi="10.1000/a"),
                    }
                }
            return {
                "result": {
                    "uids": ["22222222"],
                    "22222222": make_pubmed_record("22222222", doi="10.1000/b"),
                }
            }

        stderr_buf = io.StringIO()
        with redirect_stderr(stderr_buf):
            rc = cc.run_cli(
                ["--repo", str(self.tmp), "--cache", str(cache_path), "--strict", "--json", str(out_json)],
                fetcher=staged_fetcher,
                sleep_fn=lambda _: None,
                stdout_print=False,
            )
        self.assertEqual(rc, 0)
        self.assertEqual(attempt_chunks[0], ["11111111", "22222222"], "旧缓存未确认的 not_found 必须自动重查")
        self.assertEqual(attempt_chunks[2], ["22222222"], "第 3 次重试应仅补查前次漏返的 UID")

        # 验证真正的错号（cannot get document summary）才被记为 pubmed_not_found 并在 --strict 下返回 1
        self._write_entry(
            "问题/P03_bad_pmid.md",
            "---\ntitle: 错号\n---\n\n正文[1]。\n\n## 出处\n\n"
            "- [1] Smith J 等. 2023. PMID: 98765432. 证据等级：A。关键数字：无。\n",
        )
        rc_bad = cc.run_cli(
            ["--repo", str(self.tmp), "--cache", str(cache_path), "--strict", "--json", str(out_json)],
            fetcher=lambda chunk: {
                "result": {
                    "uids": list(chunk),
                    **{pid: {"uid": pid, "error": "cannot get document summary"} for pid in chunk},
                }
            },
            sleep_fn=lambda _: None,
            stdout_print=False,
        )
        self.assertEqual(rc_bad, 1, "NCBI 明确确认查无此号时，--strict 应返回题录硬错误退出码 1")
        data_bad = json.loads(out_json.read_text(encoding="utf-8"))
        self.assertEqual(len(data_bad["anomalies"]["pubmed_not_found"]), 1)

    # ------------------------------------------------------------------
    # 必须改 2：空目录、缺空格未解析行、同篇重复编号均能检出并在 --strict 下非零退出。
    # ------------------------------------------------------------------
    def test_must_fix_2_empty_dir_missing_space_and_duplicate_numbers(self) -> None:
        cache_path = self.tmp / "cache.json"
        out_json = self.tmp / "report.json"

        # 1) 空目录：默认模式与 --strict 均报错（退出码 2）
        empty_repo = self.tmp / "empty_repo"
        empty_repo.mkdir()
        rc_empty_default = cc.run_cli(
            ["--repo", str(empty_repo), "--cache", str(cache_path)],
            fetcher=lambda _: {"result": {"uids": []}},
            sleep_fn=lambda _: None,
            stdout_print=False,
        )
        rc_empty_strict = cc.run_cli(
            ["--repo", str(empty_repo), "--cache", str(cache_path), "--strict"],
            fetcher=lambda _: {"result": {"uids": []}},
            sleep_fn=lambda _: None,
            stdout_print=False,
        )
        self.assertNotEqual(rc_empty_default, 0)
        self.assertNotEqual(rc_empty_strict, 0)

        # 2) 方括号后缺空格（Codex 复现用例：仅有一条 `- [1]X. 证据等级：A。`）
        bad_space_only_repo = self.tmp / "bad_space_only"
        (bad_space_only_repo / "问题").mkdir(parents=True)
        (bad_space_only_repo / "问题" / "P01.md").write_text(
            "## 出处\n\n- [1]X. 证据等级：A。\n",
            encoding="utf-8",
        )
        rc_bad_only = cc.run_cli(
            ["--repo", str(bad_space_only_repo), "--cache", str(cache_path), "--strict", "--json", str(out_json)],
            fetcher=lambda _: {"result": {"uids": []}},
            sleep_fn=lambda _: None,
            stdout_print=False,
        )
        self.assertNotEqual(rc_bad_only, 0, "删掉方括号后空格导致 0 条解析时绝不能在 --strict 下返回 0")
        d_bad_only = json.loads(out_json.read_text(encoding="utf-8"))
        self.assertEqual(len(d_bad_only["anomalies"]["malformed_ref_lines"]), 2)  # 候选行未解析 + 出处小节有效条目为 0

        # 3) 同篇既有合法行，又含 `- [2]X...` / `-[3] Y...`、行尾悬空 `- [4]`（验证横向空白不跨行吞并下一条）及重复 `[1]`
        mixed_repo = self.tmp / "mixed_repo"
        (mixed_repo / "问题").mkdir(parents=True)
        (mixed_repo / "问题" / "P01.md").write_text(
            "正文纳入 150 人[1]。\n\n## 出处\n\n"
            "- [1] Smith J 等. 2023. doi:10.1000/test.1. PMID: 12345678. 证据等级：A。关键数字：150 人。\n"
            "- [1] Smith J 等. 2023. doi:10.1000/test.1. PMID: 12345678. 证据等级：A。关键数字：20 人。\n"
            "- [2]NoSpaceAfterBracket. 证据等级：A。\n"
            "-[3] NoSpaceAfterDash. 证据等级：A。\n"
            "- [4]\n"
            "- [5] Smith J 等. 2023. doi:10.1000/test.1. PMID: 12345678. 证据等级：A。关键数字：150 人。\n",
            encoding="utf-8",
        )
        rc_mixed = cc.run_cli(
            ["--repo", str(mixed_repo), "--cache", str(cache_path), "--strict", "--json", str(out_json)],
            fetcher=lambda chunk: {
                "result": {
                    "uids": list(chunk),
                    **{pid: make_pubmed_record(pid) for pid in chunk},
                }
            },
            sleep_fn=lambda _: None,
            stdout_print=False,
        )
        self.assertEqual(rc_mixed, 1, "未解析候选行与重复编号在 --strict 下必须返回 1")
        d_mixed = json.loads(out_json.read_text(encoding="utf-8"))
        self.assertEqual(len(d_mixed["anomalies"]["malformed_ref_lines"]), 3, "悬空 `- [4]` 不能跨行吞掉 `- [5]`")
        self.assertEqual(d_mixed["totals"]["citations"], 3, "[1]、重复 [1] 与 [5] 均应独立逐行解析")
        self.assertEqual(len(d_mixed["anomalies"]["duplicate_ref_numbers"]), 1)
        self.assertEqual(
            len(d_mixed["anomalies"]["body_number_anomalies"]),
            0,
            "重复编号不能覆盖首条 [1] 的关键数字（150 人仍应匹配成功）",
        )

    # ------------------------------------------------------------------
    # 必须改 3：A 级放行收紧（评论某指南的社论、系统综述方案不放行；正式指南放行；
    #          仅关键词/路径列为待核且 --strict 不判失败；人工确认签注放行并单列）。
    # ------------------------------------------------------------------
    def test_must_fix_3_grade_a_conflicts_pending_confirmed_and_formal_guideline(self) -> None:
        cache_path = self.tmp / "cache.json"
        out_json = self.tmp / "report.json"

        fake_db = {
            # 反例 1：评论某指南的社论（含 guideline + systematic review + Cochrane 字样，仍须判冲突）
            "30000001": make_pubmed_record(
                "30000001",
                title="New clinical practice guideline on low back pain: lessons from a systematic review.",
                pubtype=["Editorial"],
                source="Cochrane Database Syst Rev",
                doi="10.1000/ed.1",
            ),
            # 反例 2：系统综述方案（Protocol，即使标题含 systematic review and meta-analysis 仍须判冲突）
            "30000002": make_pubmed_record(
                "30000002",
                title="Exercise therapy for neck pain: protocol for a systematic review and meta-analysis.",
                pubtype=["Journal Article", "Systematic Review"],
                doi="10.1000/proto.2",
            ),
            # 反例 3：普通综述提及指南关键词
            "30000003": make_pubmed_record(
                "30000003",
                title="Adherence to clinical practice guidelines in sports physical therapy: a review.",
                pubtype=["Journal Article", "Review"],
                doi="10.1000/rev.3",
            ),
            # 正例：正式临床实践指南
            "30000004": make_pubmed_record(
                "30000004",
                title="Clinical Practice Guideline for Management of Frozen Shoulder.",
                pubtype=["Journal Article", "Practice Guideline"],
                doi="10.1000/cpg.4",
            ),
            # 待核：仅靠标题关键词 / care pathway，PubMed 尚未标正式 Systematic Review / Practice Guideline
            "30000005": make_pubmed_record(
                "30000005",
                title="British Elbow and Shoulder Society patient care pathway: Frozen shoulder.",
                pubtype=["Journal Article", "Review"],
                doi="10.1000/path.5",
            ),
            # 人工确认签注：A（学会立场声明） / A（国际共识） / A/指南，以及未签注共识（应进待核）
            "30000006": make_pubmed_record(
                "30000006",
                title="Position statement: nonoperative management of lateral epicondylitis in adults.",
                pubtype=["Journal Article", "Review", "Consensus Statement"],
                doi="10.1000/pos.6",
            ),
            "30000007": make_pubmed_record(
                "30000007",
                title="International consensus on groin pain terminology.",
                pubtype=["Journal Article", "Consensus Statement"],
                doi="10.1000/cons.7",
            ),
        }

        def fake_fetcher(chunk: list[str]) -> dict:
            return {"result": {"uids": list(chunk), **{pid: fake_db[pid] for pid in chunk}}}

        # 先验证 3 个反例均被拦截为冲突，--strict 返回 1
        conflict_repo = self.tmp / "conflict_repo"
        (conflict_repo / "问题").mkdir(parents=True)
        (conflict_repo / "问题" / "P01.md").write_text(
            "## 出处\n\n"
            "- [1] Smith J 等. 2023. doi:10.1000/ed.1. PMID: 30000001. 证据等级：A/指南。关键数字：无。\n"
            "- [2] Smith J 等. 2023. doi:10.1000/proto.2. PMID: 30000002. 证据等级：A。关键数字：无。\n"
            "- [3] Smith J 等. 2023. doi:10.1000/rev.3. PMID: 30000003. 证据等级：A。关键数字：无。\n",
            encoding="utf-8",
        )
        rc_conflict = cc.run_cli(
            ["--repo", str(conflict_repo), "--cache", str(cache_path), "--strict", "--json", str(out_json)],
            fetcher=fake_fetcher,
            sleep_fn=lambda _: None,
            stdout_print=False,
        )
        self.assertEqual(rc_conflict, 1, "评论某指南的社论、系统综述方案、普通综述在 --strict 下必须判失败")
        d_conflict = json.loads(out_json.read_text(encoding="utf-8"))
        self.assertEqual(len(d_conflict["anomalies"]["grade_type_conflicts"]), 3)

        # 再验证：正式指南 + 待核（路径与未签注共识）+ 3 种人工确认签注 + 无链接 NICE 指南措辞
        out_md = self.tmp / "report.md"
        pass_repo = self.tmp / "pass_repo"
        (pass_repo / "问题").mkdir(parents=True)
        (pass_repo / "问题" / "P01.md").write_text(
            "## 出处\n\n"
            "- [1] Smith J 等. 2023. doi:10.1000/cpg.4. PMID: 30000004. 证据等级：A。关键数字：无。\n"
            "- [2] Smith J 等. 2023. doi:10.1000/path.5. PMID: 30000005. 证据等级：A。关键数字：无。\n"
            "- [3] Smith J 等. 2023. doi:10.1000/pos.6. PMID: 30000006. 证据等级：A（学会立场声明）。关键数字：无。\n"
            "- [4] Smith J 等. 2023. doi:10.1000/cons.7. PMID: 30000007. 证据等级：A（国际共识）。关键数字：无。\n"
            "- [5] Smith J 等. 2023. doi:10.1000/cons.7. PMID: 30000007. 证据等级：A。关键数字：无。\n"
            "- [6] NICE. 2019. NICE NG123. 证据等级：A。关键数字：无。\n"
            "- [7] NICE. 2019. NICE NG123. https://www.nice.org.uk/guidance/ng123 . 证据等级：A/指南。关键数字：无。\n",
            encoding="utf-8",
        )
        rc_pass = cc.run_cli(
            [
                "--repo", str(pass_repo),
                "--cache", str(cache_path),
                "--strict",
                "--out", str(out_md),
                "--json", str(out_json),
            ],
            fetcher=fake_fetcher,
            sleep_fn=lambda _: None,
            stdout_print=False,
        )
        self.assertEqual(rc_pass, 0, "正式指南、A 级待核、人工确认签注在 --strict 下应返回 0")
        d_pass = json.loads(out_json.read_text(encoding="utf-8"))
        self.assertEqual(len(d_pass["anomalies"]["grade_type_conflicts"]), 0)
        self.assertEqual(
            [x["pmid"] for x in d_pass["anomalies"]["grade_a_pending_review"]],
            ["30000005", "30000007"],
            "临床路径与未附签注的共识声明均应进入 A 级待核",
        )
        self.assertEqual(
            [x["tag"] for x in d_pass["anomalies"]["grade_a_confirmed_notes"]],
            ["A（学会立场声明）", "A（国际共识）", "A/指南"],
            "三种人工确认签注均应放行并在报告单列",
        )
        md_text = out_md.read_text(encoding="utf-8")
        self.assertIn("未附链接", md_text, "未附 URL 的 NICE 指南不能在报告中误写成附官网链接")
        self.assertIn("已附官网链接", md_text)

    # ------------------------------------------------------------------
    # 建议改 2 & 3：损坏缓存告警与原子替换；`1,234人` 不拆成 1 和 234；ROUND_HALF_UP 单一舍入规则。
    # ------------------------------------------------------------------
    def test_should_fix_corrupt_cache_warning_and_number_normalization(self) -> None:
        # 1) 验证 `1,234人` 提取为 1234，而非 1 与 234；验证 ROUND_HALF_UP 中 66.5 -> 67（不匹配 66）
        self.assertTrue(cc.number_matches_with_rounding("67", ["66.5"]))
        self.assertFalse(cc.number_matches_with_rounding("66", ["66.5"]))

        cache_path = self.tmp / "corrupt_cache.json"
        cache_path.write_text("{corrupt json...", encoding="utf-8")
        out_json = self.tmp / "report.json"

        # 出处只给 1 和 234 时，正文写 `1,234人` 必须报失配（证明没有被错误拆成 1 和 234）
        self._write_entry(
            "问题/P01_num.md",
            "共纳入 1,234人[1]。\n\n## 出处\n\n"
            "- [1] Smith J 等. 2023. doi:10.1000/test.1. PMID: 12345678. 证据等级：A。关键数字：1 项队列，234 例亚组。\n",
        )
        stderr_buf = io.StringIO()
        with redirect_stderr(stderr_buf):
            rc_split = cc.run_cli(
                ["--repo", str(self.tmp), "--cache", str(cache_path), "--strict", "--json", str(out_json)],
                fetcher=lambda chunk: {
                    "result": {"uids": list(chunk), **{pid: make_pubmed_record(pid) for pid in chunk}}
                },
                sleep_fn=lambda _: None,
                stdout_print=False,
            )
        self.assertIn("读取本地 PubMed 缓存失败", stderr_buf.getvalue())
        self.assertEqual(rc_split, 1, "出处只有 1 和 234 时，正文 1,234人 必须判定为未匹配")

        # 出处写 1,234 名受试者且 66.5% 时，正文写 1,234人 与 67% 应匹配通过
        self._write_entry(
            "问题/P01_num.md",
            "共纳入 1,234人，改善率约 67%[1]。\n\n## 出处\n\n"
            "- [1] Smith J 等. 2023. doi:10.1000/test.1. PMID: 12345678. 证据等级：A。关键数字：1,234 名受试者，改善率 66.5%。\n",
        )
        rc_ok = cc.run_cli(
            ["--repo", str(self.tmp), "--cache", str(cache_path), "--strict", "--json", str(out_json)],
            fetcher=lambda _: (_ for _ in ()).throw(AssertionError("原子修复后的缓存应直接命中")),
            sleep_fn=lambda _: None,
            stdout_print=False,
        )
        self.assertEqual(rc_ok, 0)
        tmp_leftovers = [p for p in self.tmp.iterdir() if ".tmp." in p.name]
        self.assertEqual(tmp_leftovers, [], "原子替换后不应残留临时缓存文件")


class GradeATitlePrefixTest(unittest.TestCase):
    """PubMed 已标成系统综述的文献，标题以 Response to 开头也不能被判成述评。"""

    def test_systematic_review_titled_response_to_is_not_commentary(self) -> None:
        rec = make_pubmed_record(
            "30000099",
            title="Response to exercise in adults: a systematic review.",
            pubtype=["Journal Article", "Systematic Review"],
            doi="10.1000/resp.99",
        )
        verdict, _ = cc.classify_grade_a_record(rec, "- [1] X 等. 2020. J. PMID: 30000099. 证据等级：A。")
        self.assertNotEqual(verdict, "conflict")
        rec2 = make_pubmed_record("30000098", title="Response to: a new guideline.", pubtype=["Letter"], doi="10.1000/resp.98")
        verdict2, _ = cc.classify_grade_a_record(rec2, "- [2] Y 等. 2020. J. PMID: 30000098. 证据等级：A。")
        self.assertEqual(verdict2, "conflict")


if __name__ == "__main__":
    unittest.main()
