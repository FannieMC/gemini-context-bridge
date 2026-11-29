#!/usr/bin/env python3
"""
Gemini Context Bridge - 上下文无损分卷切分工具 (split_context.py)

功能说明:
1. 默认读取 ./input 目录下最新修改的 .md 备份文件（亦支持命令行传入指定文件路径）。
2. 基于状态机解析顶层 ### User / ### Gemini 轮次边界（严格无视代码块内部的 --- 分隔线与标题），
   并将 [### User + ### Gemini] 绑定为不可分割的问答原子对，确保每个分卷均以完整的 ### Gemini 结尾。
3. 自动检测并闭合任何意外未闭合的代码围栏，杜绝跨卷或吞没文末协议的闭包异常。
4. 按单卷字符上限（默认 140,000 字符）切分，并自动合并过小的末尾零头卷（< 25,000 字符）。
5. 每次执行前清空并重建 ./output 目录，在每个分卷【文首】与【文末】注入双锚点阅读协议。
"""

import re
import shutil
import sys
from pathlib import Path

INPUT_DIR = Path("input")
OUTPUT_DIR = Path("output")
LIMIT = 140_000
TAIL_MERGE_THRESHOLD = 25_000
MAX_MERGED_LIMIT = 175_000
SINGLE_TURN_WARN = 210_000
FENCE = "\x60\x60\x60"

ROLE_HEADER_RE = re.compile(r"^### (?:User|Gemini)\s*$")
FENCE_OPEN_RE = re.compile(r"^[ ]{0,3}(`{3,}|~{3,})(.*)$")


def configure_console_encoding() -> None:
    """确保在 Windows 非 UTF-8 终端下直接运行时也不会出现中文输出乱码或异常。"""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def resolve_input_file(argv: list[str]) -> Path:
    """解析输入源：优先使用命令行参数，否则自动选取 ./input 下最新的 .md 文件。"""
    if len(argv) > 1:
        src = Path(argv[1])
        if not src.is_file():
            raise FileNotFoundError(f"指定的输入文件不存在: {src}")
        return src

    if not INPUT_DIR.exists():
        INPUT_DIR.mkdir(parents=True, exist_ok=True)
        raise FileNotFoundError(
            f"已自动创建 '{INPUT_DIR}/' 目录，请将导出的 .md 备份文件放入其中后重新运行。"
        )

    candidates = [p for p in INPUT_DIR.glob("*.md") if p.is_file()]
    if not candidates:
        raise FileNotFoundError(
            f"'{INPUT_DIR}/' 目录下未找到任何 .md 文件，请放入导出的备份文件后重新运行。"
        )

    return max(candidates, key=lambda p: p.stat().st_mtime)


def split_top_level_turns(text: str) -> list[str]:
    """
    按顶层 ### User / ### Gemini 边界切分对话块：
    - 严格追踪代码围栏（``` / ~~~ 及动态反引号长度），绝不在代码块内部切分；
    - 忽略 Gemini 回复正文中自带的 --- 分隔线，保证单条 ### Gemini 回复完整不被劈开。
    """
    normalized = text.replace("\r\n", "\n")
    lines = normalized.split("\n")

    blocks: list[list[str]] = []
    cur_lines: list[str] = []
    fence_char: str | None = None
    fence_len = 0

    for line in lines:
        # 追踪 CommonMark 代码围栏状态
        m = FENCE_OPEN_RE.match(line)
        if m:
            marker, rest = m.group(1), m.group(2)
            ch = marker[0]
            ln = len(marker)
            if fence_char is None:
                # 围栏开启（反引号围栏的 info string 不能包含反引号）
                if not (ch == "`" and "`" in rest):
                    fence_char = ch
                    fence_len = ln
            elif ch == fence_char and ln >= fence_len and rest.strip() == "":
                # 围栏闭合
                fence_char = None
                fence_len = 0

        # 仅在非代码块顶层识别 ### User / ### Gemini 轮次起点
        if fence_char is None and ROLE_HEADER_RE.match(line):
            if cur_lines:
                # 剥离上一轮末尾用于分隔轮次的 "\n\n---\n\n"
                while cur_lines and cur_lines[-1].strip() == "":
                    cur_lines.pop()
                if cur_lines and cur_lines[-1].strip() == "---":
                    cur_lines.pop()
                    while cur_lines and cur_lines[-1].strip() == "":
                        cur_lines.pop()
                if cur_lines:
                    blocks.append(cur_lines)
            cur_lines = [line]
        else:
            cur_lines.append(line)

    if cur_lines:
        while cur_lines and cur_lines[-1].strip() == "":
            cur_lines.pop()
        if cur_lines:
            blocks.append(cur_lines)

    return ["\n".join(b).strip() for b in blocks if any(x.strip() for x in b)]


def ensure_closed_fences(md_text: str) -> str:
    """防御性检查：若正文末尾存在未闭合的代码围栏，自动补全闭合围栏，防止吞没文末协议。"""
    fence_char: str | None = None
    fence_len = 0

    for line in md_text.split("\n"):
        m = FENCE_OPEN_RE.match(line)
        if m:
            marker, rest = m.group(1), m.group(2)
            ch = marker[0]
            ln = len(marker)
            if fence_char is None:
                if not (ch == "`" and "`" in rest):
                    fence_char = ch
                    fence_len = ln
            elif ch == fence_char and ln >= fence_len and rest.strip() == "":
                fence_char = None
                fence_len = 0

    if fence_char is not None:
        return f"{md_text}\n{fence_char * fence_len}"
    return md_text


def build_turn_pairs(text: str) -> list[str]:
    """将 [### User + ### Gemini] 绑定为原子对，保证每个切分点严格落在 ### Gemini 末尾。"""
    raw_blocks = split_top_level_turns(text)
    turn_pairs: list[str] = []
    i = 0
    while i < len(raw_blocks):
        cur_block = raw_blocks[i]
        if (
            cur_block.startswith("### User")
            and i + 1 < len(raw_blocks)
            and raw_blocks[i + 1].startswith("### Gemini")
        ):
            combined = cur_block + "\n\n---\n\n" + raw_blocks[i + 1]
            turn_pairs.append(ensure_closed_fences(combined))
            i += 2
        else:
            turn_pairs.append(ensure_closed_fences(cur_block))
            i += 1
    return turn_pairs


def pack_chunks(turn_pairs: list[str], limit: int = LIMIT) -> list[str]:
    """按单卷字符上限打包问答原子对，并自动合并末尾过小的零头分卷。"""
    chunks: list[str] = []
    cur: list[str] = []
    cur_len = 0

    for idx, pair in enumerate(turn_pairs, 1):
        if len(pair) > SINGLE_TURN_WARN:
            print(
                f"[警告] 第 {idx} 组对话长达 {len(pair):,} 字符，接近网页端单轮内联解析上限（~237k），建议单独上传该卷。"
            )
        if cur and cur_len + len(pair) > limit:
            chunks.append("\n\n---\n\n".join(cur))
            cur, cur_len = [pair], len(pair)
        else:
            cur.append(pair)
            cur_len += len(pair) + 7

    if cur:
        chunks.append("\n\n---\n\n".join(cur))

    # 若最后一卷过小（如仅剩 1~2 万字符零头），且合并后仍远低于网页端 ~237k 上限，则并入前一卷减少投喂轮次
    if (
        len(chunks) >= 2
        and len(chunks[-1]) < TAIL_MERGE_THRESHOLD
        and len(chunks[-2]) + 7 + len(chunks[-1]) <= MAX_MERGED_LIMIT
    ):
        tail = chunks.pop()
        chunks[-1] = chunks[-1] + "\n\n---\n\n" + tail

    return chunks


def build_header(idx: int, total: int) -> str:
    """生成文首读取协议：放开固定步长限制，仅要求按自然顺序通读、不跳读、不提前操作。"""
    status_label = (
        f"第 {idx}/{total} 卷（传输中，尚未输入整齐）"
        if idx < total
        else f"第 {idx}/{total} 卷（最终卷，即将输入整齐）"
    )
    return (
        f"{FENCE}text\n"
        f"[上下文分卷阅读协议 — {status_label}]\n\n"
        f"1. 自然顺序通读：请从开头至末尾按自然顺序完整通读本卷正文（可按读取工具支持的最大范围一次性或大跨度连续读取，无需刻意拆碎步长；但严禁跳过中间段落或直接跳读文末）。\n"
        f"2. 多卷逐一处理：若本轮同时附带多个分卷，请按卷号顺序逐卷完整通读，并为每一卷独立输出状态消化，不可合并省略。\n"
        f"3. 渐进式角色代入：在按顺序阅读对话的过程中，同步识别并逐步带入你在原会话中的专业角色、视角定位与协作约束。\n"
        f"4. 行动边界：允许使用只读方式读取上下文附件；在全部 {total} 卷通读整合完毕并获得我的明确指令前，严禁修改工作区文件、执行终端命令/构建或发起外部搜索。\n"
        f"{FENCE}\n\n---\n\n"
    )


def build_footer(idx: int, total: int) -> str:
    """生成文末闭环指令：触发阶段消化或最终交接快照。"""
    if idx < total:
        return (
            f"\n\n---\n\n"
            f"{FENCE}text\n"
            f"[第 {idx}/{total} 卷正文结束 — 尚未输入整齐]\n\n"
            f"输出要求：\n"
            f"1. 确认已按自然顺序完整通读第 {idx}/{total} 卷全部正文（未跳过中间内容）；\n"
            f"2. 以你在原会话中确立的角色视角，输出一份高密度的《第 {idx}/{total} 卷状态消化》（提炼本卷关键信息增量、规则/设定演变与潜在风险），并标注为 [阶段中间态，待后续分卷覆盖]；\n"
            f"3. 输出本卷消化后立即停止（若本轮还有下一卷附件，请继续按顺序通读下一卷），严禁提前推进任务、修改工作区文件或执行构建/命令，等待第 {idx + 1}/{total} 卷。\n"
            f"{FENCE}"
        )

    return (
        f"\n\n---\n\n"
        f"{FENCE}text\n"
        f"[第 {total}/{total} 卷正文结束 — 全部上下文已输入整齐]\n\n"
        f"最终整合与交接指令：\n"
        f"1. 确认已完整通读本卷，并已串联第 1 至第 {total} 卷的全部上下文；\n"
        f"2. 完全锁定你在原会话中的角色定位与全部记忆，输出一份结构化的《最终状态交接快照》，需涵盖：已锁定的最终规则或设定（自动覆盖此前中途推翻的旧内容）、当前完整进展与核心成果、尚存的卡点或待办事项；\n"
        f"3. 输出快照后即停止，在获得我的明确下一步指令之前，严禁修改工作区文件、执行终端命令/构建或发起外部搜索。\n"
        f"{FENCE}"
    )


def main() -> int:
    configure_console_encoding()

    try:
        src = resolve_input_file(sys.argv)
    except FileNotFoundError as exc:
        print(f"[提示] {exc}")
        return 1

    text = src.read_text(encoding="utf-8")
    turn_pairs = build_turn_pairs(text)
    chunks = pack_chunks(turn_pairs, LIMIT)

    if not chunks:
        print(f"[错误] 源文件 '{src.as_posix()}' 内容为空或未识别到有效对话节点，未生成任何分卷。")
        return 1

    total = len(chunks)

    # 清空并重建 output 目录，确保只包含本次输出的文件
    if OUTPUT_DIR.exists():
        shutil.rmtree(OUTPUT_DIR)
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)

    print(f"[源文件] {src.as_posix()} ({len(text):,} 字符 | {len(turn_pairs)} 组对话)")

    for idx, body in enumerate(chunks, 1):
        final_text = build_header(idx, total) + body + build_footer(idx, total)
        last_role = (
            "### Gemini"
            if "\n\n---\n\n### Gemini" in body or body.startswith("### Gemini")
            else "### User"
        )
        out = OUTPUT_DIR / f"{src.stem}_part{idx}_of_{total}.md"
        out.write_text(final_text, encoding="utf-8")
        line_count = final_text.count("\n") + 1
        print(
            f"[分卷 {idx}/{total}] {out.as_posix()} | {len(final_text):,} 字符 | {line_count:,} 行 | 正文末尾: {last_role}"
        )

    print(f"[汇总] 已清空旧输出并生成 {total} 个分卷至 ./{OUTPUT_DIR.as_posix()} 目录。")
    return 0


if __name__ == "__main__":
    sys.exit(main())