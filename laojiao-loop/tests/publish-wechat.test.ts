/**
 * 公众号发布：纯函数部分（markdown 转正文、标题提取、PNG 生成、凭据检查）。
 * 网络调用不在单测里。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  markdownToHtml,
  solidPng,
  titleOf,
  wechatCredentialsFrom,
} from "@laojiaogo/kernel/publish-wechat.ts";

test("markdown 转正文：标题、段落、加粗、引用、列表", () => {
  const html = markdownToHtml("# 大标题\n\n第一段有 **重点** 和 [链接](https://a.example/x)。\n\n> 引用一句\n\n- 要点一\n- 要点二");
  assert.ok(html.includes("<h1>大标题</h1>"));
  assert.ok(html.includes("<strong>重点</strong>"));
  assert.ok(html.includes('<a href="https://a.example/x">链接</a>'));
  assert.ok(html.includes("<blockquote>"));
  assert.ok(html.includes("<li>要点一</li>"));
});

test("markdown 转正文：内容里的 HTML 会被转义", () => {
  const html = markdownToHtml("正文里有 <script>alert(1)</script> 这类内容");
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;"));
});

test("标题提取：取第一个标题行，去掉符号，超长截断", () => {
  assert.equal(titleOf("# **Agent 元年**：一周综述"), "Agent 元年：一周综述");
  assert.equal(titleOf("第一行不是标题\n\n正文"), "第一行不是标题");
  assert.equal(titleOf("# " + "很".repeat(100)).length, 60);
});

test("PNG 生成：签名、尺寸、IEND 完整", () => {
  const png = solidPng(900, 383, [10, 20, 30]);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(png.readUInt32BE(16), 900);
  assert.equal(png.readUInt32BE(20), 383);
  assert.ok(png.subarray(-8, -4).toString("ascii") === "IEND");
});

test("凭据：缺哪个变量就报哪个，不报值", () => {
  const missing = wechatCredentialsFrom({});
  assert.equal(missing.credentials, null);
  assert.ok(missing.unavailable!.includes("LAOJIAOGO_WECHAT_APPID"));
  assert.ok(missing.unavailable!.includes("LAOJIAOGO_WECHAT_SECRET"));
  const ok = wechatCredentialsFrom({ LAOJIAOGO_WECHAT_APPID: "wx123", LAOJIAOGO_WECHAT_SECRET: "s" });
  assert.deepEqual(ok.credentials, { appid: "wx123", secret: "s" });
  assert.equal(ok.unavailable, null);
});
