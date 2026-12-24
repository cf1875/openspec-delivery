#!/usr/bin/env node
/**
 * OpenSpec 交付流水线 CLI 入口。
 *
 * 真正的命令实现与说明在 lib.mjs。这里只负责调用并把退出码交给进程。
 * 所有命令向 stdout 输出 JSON，便于 workflow 子 agent 直接解析。
 */
import { runCli } from './lib.mjs';

process.exitCode = runCli(process.argv.slice(2));
