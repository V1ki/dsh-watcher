#!/usr/bin/env python3
"""Ephemeral Frida Qt5 UI helper for macOS WeChat 4.2.x (AX-free fallback).

Reads a single JSON request from stdin (or CLI flags), attaches ephemerally to
the running WeChat process, inspects/switches/focuses via standard Qt5
QMetaObject ABI + verified ChatMasterView::SelectSession profile, drains
main-queue callbacks safely before unloading/detaching, and emits one JSON line
on stdout (exit 0 on ok, 1 on error).
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time

WECHAT_COMM = '/Applications/WeChat.app/Contents/MacOS/WeChat'
WXID_RE = re.compile(r'^[\w@.\-]{1,200}$')
VALID_ACTIONS = frozenset({'inspect', 'open_chat', 'focus_input', 'read_input', 'clear_refer'})
DRAIN_INITIAL_MS = 2000
DRAIN_POLL_MS = 2000
DRAIN_EXTRA_S = 15.0

FRIDA_JS = r"""
'use strict';

const PROFILES = {
  '4c4c444b55553144a1faf7143c01ad1f': {
    arch: 'x64',
    build: 270688,
    selectSessionOff: 0xa0e630,
    selectSessionPrologue: '554889e541574156',
    usernameOff: 0x268,
  },
  '66f21558fb363ec38e63a1ddd2cff8e5': {
    arch: 'x64',
    build: 270416,
    selectSessionOff: 0xac4be0,
    selectSessionPrologue: '554889e541574156',
    usernameOff: 0x258,
  },
};

const DRAFT_ERROR_MSG = '微信中已有未发送草稿或引用，暂停自动操作';

function hexOf(p, n) {
  return Array.from(new Uint8Array(p.readByteArray(n)), (b) => b.toString(16).padStart(2, '0')).join('');
}

function readMachOUuid(base) {
  let lc = base.add(32);
  const count = base.add(16).readU32();
  for (let i = 0; i < count && i < 256; i++) {
    const cmd = lc.readU32();
    const size = lc.add(4).readU32();
    if (size < 8 || size > 65536) return null;
    if (cmd === 0x1b) return hexOf(lc.add(8), 16);
    lc = lc.add(size);
  }
  return null;
}

function fail(code, error, extra) {
  const out = { ok: false, code, error: String(error || code) };
  if (extra && typeof extra === 'object') Object.assign(out, extra);
  return out;
}

const pendingCallbacks = new Set();

try {
  if (Process.arch !== 'x64') {
    throw { code: 'unsupported_build', error: 'Unsupported arch: ' + Process.arch };
  }
  const core = Process.enumerateModules().find((m) => m.name === 'wechat.dylib' && m.size > 100000000);
  if (!core) {
    throw { code: 'unsupported_build', error: 'wechat.dylib not found' };
  }
  const uuid = readMachOUuid(core.base);
  const profile = uuid ? PROFILES[uuid] : null;
  if (!profile || profile.arch !== Process.arch) {
    throw { code: 'unsupported_build', error: 'Unsupported WeChat build UUID: ' + (uuid || 'unknown') };
  }
  const selectSessionAddr = core.base.add(profile.selectSessionOff);
  if (hexOf(selectSessionAddr, profile.selectSessionPrologue.length / 2) !== profile.selectSessionPrologue) {
    throw { code: 'unsupported_build', error: 'ChatMasterView::SelectSession prologue mismatch' };
  }

  const gexp = (n) => Module.getGlobalExportByName(n);
  const nf = (a, r, p) => new NativeFunction(a, r, p);
  const libcpp = Process.getModuleByName('libc++.1.dylib');
  const strAssign = nf(
    libcpp.getExportByName('_ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6assignEPKcm'),
    'pointer',
    ['pointer', 'pointer', 'ulong'],
  );
  const strDtor = nf(
    libcpp.getExportByName('_ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEED1Ev'),
    'void',
    ['pointer'],
  );
  const strlenFn = nf(gexp('strlen'), 'ulong', ['pointer']);
  const mainQueue = gexp('_dispatch_main_q');
  const dispatchAsyncF = nf(gexp('dispatch_async_f'), 'void', ['pointer', 'pointer', 'pointer']);

  const objcGetClass = nf(gexp('objc_getClass'), 'pointer', ['pointer']);
  const selRegister = nf(gexp('sel_registerName'), 'pointer', ['pointer']);
  const objcMsgSend = nf(gexp('objc_msgSend'), 'pointer', ['pointer', 'pointer']);
  const objcMsgSendU8 = nf(gexp('objc_msgSend'), 'uint8', ['pointer', 'pointer']);
  const objcMsgSendU64 = nf(gexp('objc_msgSend'), 'pointer', ['pointer', 'pointer', 'ulong']);
  const objectGetClass = nf(gexp('object_getClass'), 'pointer', ['pointer']);
  const classGetIvar = nf(gexp('class_getInstanceVariable'), 'pointer', ['pointer', 'pointer']);
  const ivarGetOffset = nf(gexp('ivar_getOffset'), 'long', ['pointer']);

  const nsAppCls = objcGetClass(Memory.allocUtf8String('NSApplication'));
  const selSharedApp = selRegister(Memory.allocUtf8String('sharedApplication'));
  const selModalWindow = selRegister(Memory.allocUtf8String('modalWindow'));
  const selWindows = selRegister(Memory.allocUtf8String('windows'));
  const selCount = selRegister(Memory.allocUtf8String('count'));
  const selObjectAtIndex = selRegister(Memory.allocUtf8String('objectAtIndex:'));
  const selIsVisible = selRegister(Memory.allocUtf8String('isVisible'));
  const selContentView = selRegister(Memory.allocUtf8String('contentView'));
  const ivarPlatformWinName = Memory.allocUtf8String('m_platformWindow');

  const selectSessionFn = nf(selectSessionAddr, 'void', ['pointer', 'pointer', 'pointer', 'uint8', 'uint8']);

  const coreRanges = Process.enumerateRanges('r--').filter((r) => r.file && r.file.path.includes('wechat.dylib'));
  const minPtr = ptr('0x100000000');
  const maxPtr = ptr('0x800000000000');

  function isValidPtr(p) {
    return p.compare(minPtr) > 0 && p.compare(maxPtr) < 0;
  }

  function inCore(p) {
    for (let i = 0; i < coreRanges.length; i++) {
      const r = coreRanges[i];
      if (p.compare(r.base) >= 0 && p.compare(r.base.add(r.size)) < 0) return true;
    }
    return false;
  }

  function isVerifiedQObject(p) {
    try {
      if (!isValidPtr(p)) return false;
      const vt = p.readPointer();
      if (!inCore(vt)) return false;
      const d = p.add(8).readPointer();
      if (!isValidPtr(d)) return false;
      const dVt = d.readPointer();
      if (!inCore(dVt)) return false;
      return d.add(8).readPointer().equals(p);
    } catch (_) {
      return false;
    }
  }

  const metaCache = new Map();
  const metaFnCache = new Map();

  function getMetaObject(qobj) {
    const vt = qobj.readPointer();
    const fnPtr = vt.readPointer();
    const key = fnPtr.toString();
    let fn = metaFnCache.get(key);
    if (!fn) {
      fn = nf(fnPtr, 'pointer', ['pointer']);
      metaFnCache.set(key, fn);
    }
    return fn(qobj);
  }

  function readQt5StringData(stringdata, idx) {
    const entry = stringdata.add(idx * 24);
    const size = entry.add(4).readS32();
    const offset = Number(entry.add(16).readS64());
    if (size < 0 || size > 4096) return '';
    return entry.add(offset).readUtf8String(size);
  }

  function parseMetaObject(mo) {
    if (!inCore(mo)) return null;
    const key = mo.toString();
    const cached = metaCache.get(key);
    if (cached) return cached;
    const stringdata = mo.add(8).readPointer();
    const data = mo.add(16).readPointer();
    if (!inCore(stringdata) || !inCore(data)) return null;
    const className = readQt5StringData(stringdata, data.add(4).readU32());
    const methodCount = data.add(16).readU32();
    const methodData = data.add(20).readU32();
    const propCount = data.add(24).readU32();
    const propData = data.add(28).readU32();
    const methods = [];
    for (let i = 0; i < methodCount && i < 200; i++) {
      const b = methodData + i * 5;
      methods.push({
        i,
        name: readQt5StringData(stringdata, data.add(b * 4).readU32()),
        argc: data.add((b + 1) * 4).readU32(),
      });
    }
    const props = [];
    for (let i = 0; i < propCount && i < 100; i++) {
      const b = propData + i * 3;
      props.push({
        i,
        name: readQt5StringData(stringdata, data.add(b * 4).readU32()),
      });
    }
    const staticMetacallPtr = mo.add(24).readPointer();
    const parsed = {
      className,
      staticMetacall: inCore(staticMetacallPtr)
        ? nf(staticMetacallPtr, 'void', ['pointer', 'int', 'int', 'pointer'])
        : null,
      superMo: mo.readPointer(),
      methods,
      props,
    };
    metaCache.set(key, parsed);
    return parsed;
  }

  function getClassName(qobj) {
    const p = parseMetaObject(getMetaObject(qobj));
    return p ? p.className : null;
  }

  function findPropMeta(qobj, propName) {
    let mo = getMetaObject(qobj);
    for (let d = 0; d < 16 && inCore(mo); d++) {
      const parsed = parseMetaObject(mo);
      if (!parsed) break;
      for (let i = 0; i < parsed.props.length; i++) {
        if (parsed.props[i].name === propName) return { parsed, prop: parsed.props[i] };
      }
      mo = parsed.superMo;
    }
    return null;
  }

  function findMethodMeta(qobj, methodName, argc) {
    let mo = getMetaObject(qobj);
    for (let d = 0; d < 16 && inCore(mo); d++) {
      const parsed = parseMetaObject(mo);
      if (!parsed) break;
      for (let i = 0; i < parsed.methods.length; i++) {
        const m = parsed.methods[i];
        if (m.name === methodName && (argc === undefined || m.argc === argc)) {
          return { parsed, method: m };
        }
      }
      mo = parsed.superMo;
    }
    return null;
  }

  function callStaticMetacall(fn, qobj, callType, localIdx, argsArr) {
    const argv = Memory.alloc(Math.max(1, argsArr.length) * 8);
    for (let i = 0; i < argsArr.length; i++) {
      argv.add(i * 8).writePointer(argsArr[i]);
    }
    fn(qobj, callType, localIdx, argv);
  }

  function readQString(qstrPtr) {
    try {
      const d = qstrPtr.readPointer();
      if (!isValidPtr(d)) return '';
      const size = d.add(4).readS32();
      if (size <= 0 || size > 65536) return '';
      const offset = Number(d.add(16).readS64());
      return d.add(offset).readUtf16String(size);
    } catch (_) {
      return '';
    }
  }

  function readStdStringX64(p) {
    try {
      const b0 = p.readU8();
      let len = 0;
      let data = NULL;
      if ((b0 & 1) === 0) {
        len = b0 >>> 1;
        data = p.add(1);
      } else {
        const cap = Number(p.readU64());
        len = Number(p.add(8).readU64());
        data = p.add(16).readPointer();
        if (len > cap || len > 512 || !isValidPtr(data)) return '';
      }
      if (len <= 0 || len > 256) return '';
      const s = data.readUtf8String(len);
      return s && s.length === len ? s : '';
    } catch (_) {
      return '';
    }
  }

  const staticEmptyQArrayData = Memory.alloc(32);
  staticEmptyQArrayData.writeS32(-1);
  staticEmptyQArrayData.add(4).writeS32(0);
  staticEmptyQArrayData.add(8).writeU32(0);
  staticEmptyQArrayData.add(16).writeS64(24);
  staticEmptyQArrayData.add(24).writeU16(0);

  function readPropQString(qobj, propName) {
    const hit = findPropMeta(qobj, propName);
    if (!hit || !hit.parsed.staticMetacall) return '';
    const qstr = Memory.alloc(8);
    qstr.writePointer(staticEmptyQArrayData);
    callStaticMetacall(hit.parsed.staticMetacall, qobj, 1, hit.prop.i, [qstr]);
    return readQString(qstr);
  }

  function readPropBool(qobj, propName) {
    const hit = findPropMeta(qobj, propName);
    if (!hit || !hit.parsed.staticMetacall) return null;
    const buf = Memory.alloc(8);
    buf.writeU8(0);
    callStaticMetacall(hit.parsed.staticMetacall, qobj, 1, hit.prop.i, [buf]);
    return buf.readU8() !== 0;
  }

  function readPropRect(qobj, propName) {
    const hit = findPropMeta(qobj, propName);
    if (!hit || !hit.parsed.staticMetacall) return null;
    const buf = Memory.alloc(16);
    callStaticMetacall(hit.parsed.staticMetacall, qobj, 1, hit.prop.i, [buf]);
    const x1 = buf.readS32();
    const y1 = buf.add(4).readS32();
    const x2 = buf.add(8).readS32();
    const y2 = buf.add(12).readS32();
    return { x: x1, y: y1, width: x2 - x1 + 1, height: y2 - y1 + 1 };
  }

  function getChildren(qobj) {
    const d = qobj.add(8).readPointer();
    const listD = d.add(24).readPointer();
    if (!isValidPtr(listD)) return [];
    const begin = listD.add(8).readS32();
    const end = listD.add(12).readS32();
    if (begin < 0 || end < begin || end - begin > 5000) return [];
    const out = [];
    for (let i = begin; i < end; i++) {
      const c = listD.add(16 + i * 8).readPointer();
      if (isVerifiedQObject(c)) out.push(c);
    }
    return out;
  }

  function isModalActive() {
    if (nsAppCls.isNull()) return false;
    const nsApp = objcMsgSend(nsAppCls, selSharedApp);
    if (nsApp.isNull()) return false;
    return !objcMsgSend(nsApp, selModalWindow).isNull();
  }

  function findMainWindow() {
    if (nsAppCls.isNull()) return NULL;
    const nsApp = objcMsgSend(nsAppCls, selSharedApp);
    if (nsApp.isNull()) return NULL;
    const wins = objcMsgSend(nsApp, selWindows);
    if (wins.isNull()) return NULL;
    const count = Number(objcMsgSend(wins, selCount));
    for (let i = 0; i < count; i++) {
      const w = objcMsgSendU64(wins, selObjectAtIndex, i);
      if (w.isNull() || objcMsgSendU8(w, selIsVisible) === 0) continue;
      const cv = objcMsgSend(w, selContentView);
      if (cv.isNull()) continue;
      const iv = classGetIvar(objectGetClass(cv), ivarPlatformWinName);
      if (iv.isNull()) continue;
      const qcocoaWin = cv.add(Number(ivarGetOffset(iv)) + 8).readPointer();
      if (!isValidPtr(qcocoaWin)) continue;
      const surf = qcocoaWin.add(24).readPointer();
      if (!isValidPtr(surf)) continue;
      const qwin = surf.sub(16);
      if (!isVerifiedQObject(qwin)) continue;
      const cand = qwin.add(48).readPointer();
      if (isVerifiedQObject(cand) && getClassName(cand) === 'mmui::MainWindow') {
        return cand;
      }
    }
    return NULL;
  }

  function globalRectOf(widget, mainWin, winBounds) {
    const r0 = readPropRect(widget, 'geometry');
    if (!r0 || !winBounds) return null;
    let x = winBounds.x;
    let y = winBounds.y;
    let cur = widget;
    for (let i = 0; i < 32 && !cur.isNull() && !cur.equals(mainWin); i++) {
      const r = readPropRect(cur, 'geometry');
      if (r) {
        x += r.x;
        y += r.y;
      }
      const d = cur.add(8).readPointer();
      if (!isValidPtr(d)) break;
      const parent = d.add(16).readPointer();
      if (!isVerifiedQObject(parent)) break;
      cur = parent;
    }
    return { x, y, width: r0.width, height: r0.height };
  }

  function locateWidgets(mainWin) {
    const res = {
      masterView: null,
      msgPage: null,
      inputView: null,
      inputField: null,
    };
    function walk(obj, depth) {
      if (depth > 32) return;
      const cn = getClassName(obj);
      if (cn === 'mmui::ChatMasterView' && !res.masterView) res.masterView = obj;
      else if (cn === 'mmui::ChatMessagePage' && !res.msgPage) res.msgPage = obj;
      else if (cn === 'mmui::ChatInputView' && !res.inputView) res.inputView = obj;
      else if (cn === 'mmui::ChatInputField' && !res.inputField) res.inputField = obj;
      const kids = getChildren(obj);
      for (let i = 0; i < kids.length; i++) walk(kids[i], depth + 1);
    }
    walk(mainWin, 0);
    return res;
  }

  function collectStateOnMain() {
    if (isModalActive()) {
      return { error: fail('modal_active', '微信当前存在模态弹窗，暂停自动操作') };
    }
    const mainWin = findMainWindow();
    if (mainWin.isNull()) {
      return { error: fail('main_window_not_found', '未找到可见的微信主窗口') };
    }
    const windowBounds = readPropRect(mainWin, 'geometry');
    const widgets = locateWidgets(mainWin);
    const { msgPage, inputView, inputField } = widgets;

    const inputVisible = Boolean(inputField && readPropBool(inputField, 'visible') === true);
    const inputFocused = Boolean(inputVisible && inputField && readPropBool(inputField, 'focus') === true);
    const draftText = inputVisible && inputField ? readPropQString(inputField, 'plainText') : '';
    const sessionWxid = inputVisible && inputView ? readStdStringX64(inputView.add(profile.usernameOff)) : '';

    let chatTitle = '';
    let chatCount = '';
    if (msgPage) {
      const msgKids = getChildren(msgPage);
      const titleBar = msgKids.find((c) => getClassName(c) === 'mmui::ChatTitleBarMasterView');
      if (titleBar) {
        function walkTitle(o, d) {
          if (d > 14) return;
          if (getClassName(o) === 'mmui::XTextView' && readPropBool(o, 'visible') === true) {
            const on = readPropQString(o, 'objectName');
            if (on === 'current_chat_name_label' && !chatTitle) {
              chatTitle = readPropQString(o, 'Text');
            } else if (on === 'current_chat_count_label' && !chatCount) {
              chatCount = readPropQString(o, 'Text');
            }
          }
          const kids = getChildren(o);
          for (let i = 0; i < kids.length; i++) walkTitle(kids[i], d + 1);
        }
        walkTitle(titleBar, 0);
      }
    }

    let hasRefer = false;
    let referView = null;
    let composeReferView = null;
    let sendBtn = null;
    if (inputView) {
      function walkInput(o, d) {
        if (d > 12) return;
        const cn = getClassName(o);
        if ((cn === 'mmui::ComposeReferView' || cn === 'mmui::ReferView') && readPropBool(o, 'visible') === true) {
          hasRefer = true;
          if (cn === 'mmui::ComposeReferView' && !composeReferView) composeReferView = o;
          if (!referView) referView = o;
        }
        if (!sendBtn && cn === 'mmui::XOutlineButton' && readPropQString(o, 'Text') === '发送') {
          sendBtn = o;
        }
        const kids = getChildren(o);
        for (let i = 0; i < kids.length; i++) walkInput(kids[i], d + 1);
      }
      walkInput(inputView, 0);
    }

    let referText = '';
    let referCloseBtn = null;
    let referCloseFallback = null;
    const referRoot = composeReferView || referView;
    if (hasRefer && referRoot) {
      const textParts = [];
      function walkRefer(o, d) {
        if (d > 12) return;
        const cn = getClassName(o);
        if (readPropBool(o, 'visible') === true) {
          if (cn === 'mmui::XTextView') {
            const t = readPropQString(o, 'Text').trim();
            if (t) textParts.push(t);
          } else if (cn === 'mmui::XButton') {
            const acc = readPropQString(o, 'accessibleName').trim();
            if (acc === '删除引用消息' && !referCloseBtn) {
              referCloseBtn = o;
            } else if (!referCloseFallback) {
              referCloseFallback = o;
            }
          }
        }
        const kids = getChildren(o);
        for (let i = 0; i < kids.length; i++) walkRefer(kids[i], d + 1);
      }
      walkRefer(referRoot, 0);
      referText = textParts.join(' ');
    }
    const chosenCloseBtn = referCloseBtn || referCloseFallback;
    const referCloseRect = chosenCloseBtn ? globalRectOf(chosenCloseBtn, mainWin, windowBounds) : null;

    const inputRect = inputVisible && inputField ? globalRectOf(inputField, mainWin, windowBounds) : null;
    let sendButtonRect = null;
    let sendButtonEnabled = false;
    if (sendBtn && readPropBool(sendBtn, 'visible') === true) {
      sendButtonRect = globalRectOf(sendBtn, mainWin, windowBounds);
      const qtEnabled = readPropBool(sendBtn, 'enabled') === true;
      const xDisabled = readPropBool(sendBtn, 'Disabled') === true;
      sendButtonEnabled = qtEnabled && !xDisabled;
    }

    return {
      mainWin,
      widgets: Object.assign({}, widgets, { composeReferView, referCloseBtn: chosenCloseBtn }),
      state: {
        windowBounds,
        sessionWxid,
        chatTitle,
        chatCount,
        inputVisible,
        inputFocused,
        draftText,
        hasRefer,
        referText,
        referCloseRect,
        inputRect,
        sendButtonRect,
        sendButtonEnabled,
      },
    };
  }

  function focusInputFieldSafe(inputField) {
    if (!inputField) return false;
    if (readPropBool(inputField, 'visible') !== true) return false;
    const hit = findMethodMeta(inputField, 'setFocus', 0);
    if (!hit || !hit.parsed.staticMetacall) return false;
    callStaticMetacall(hit.parsed.staticMetacall, inputField, 0, hit.method.i, [NULL]);
    return true;
  }

  function clearReferSafe(composeReferView) {
    if (!composeReferView) return false;
    if (readPropBool(composeReferView, 'visible') !== true) return false;
    const hit = findMethodMeta(composeReferView, 'OnDelete', 0);
    if (!hit || !hit.parsed.staticMetacall) return false;
    callStaticMetacall(hit.parsed.staticMetacall, composeReferView, 0, hit.method.i, [NULL]);
    return true;
  }

  function runOnMain(fn, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      const cb = new NativeCallback(() => {
        let res;
        try {
          if (!timedOut) res = fn();
        } catch (err) {
          res = fail('helper_error', err && err.message ? err.message : String(err));
        }
        setTimeout(() => {
          pendingCallbacks.delete(cb);
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(res);
          }
        }, 45);
      }, 'void', ['pointer']);
      pendingCallbacks.add(cb);
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          timedOut = true;
          resolve(fail('timeout', 'Main-queue Qt operation timed out'));
        }
      }, timeoutMs);
      dispatchAsyncF(mainQueue, NULL, cb);
    });
  }

  function sleepMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  rpc.exports = {
    async dispatch(req) {
      const action = typeof req.action === 'string' ? req.action.trim() : '';
      const timeoutMs = Math.max(1000, Math.min(15000, Number(req.timeoutMs) || 5000));
      const deadline = Date.now() + timeoutMs;

      if (action === 'inspect') {
        return runOnMain(() => {
          const snap = collectStateOnMain();
          if (snap.error) return snap.error;
          return Object.assign({ ok: true, code: 'ok' }, snap.state);
        }, timeoutMs);
      }

      if (action === 'read_input') {
        const expectedSession = typeof req.expectedSession === 'string' ? req.expectedSession.trim() : '';
        return runOnMain(() => {
          const snap = collectStateOnMain();
          if (snap.error) return snap.error;
          if (expectedSession && (!snap.state.inputVisible || snap.state.sessionWxid !== expectedSession)) {
            return fail('session_mismatch', '当前会话与预期目标不一致或输入框不可见', snap.state);
          }
          return Object.assign({ ok: true, code: 'ok' }, snap.state);
        }, timeoutMs);
      }

      if (action === 'focus_input') {
        const expectedSession = typeof req.expectedSession === 'string' ? req.expectedSession.trim() : '';
        if (!expectedSession) return fail('invalid_input', 'Missing expectedSession');
        return runOnMain(() => {
          const snap = collectStateOnMain();
          if (snap.error) return snap.error;
          if (!snap.state.inputVisible || snap.state.sessionWxid !== expectedSession) {
            return fail('session_mismatch', '当前会话与预期目标不一致或输入框不可见', snap.state);
          }
          focusInputFieldSafe(snap.widgets.inputField);
          const after = collectStateOnMain();
          if (after.error) return after.error;
          return Object.assign({ ok: true, code: 'ok' }, after.state);
        }, timeoutMs);
      }

      if (action === 'clear_refer') {
        const expectedSession = typeof req.expectedSession === 'string' ? req.expectedSession.trim() : '';
        if (!expectedSession) return fail('invalid_input', 'Missing expectedSession');
        const first = await runOnMain(() => {
          const snap = collectStateOnMain();
          if (snap.error) return snap.error;
          if (!snap.state.inputVisible || snap.state.sessionWxid !== expectedSession) {
            return fail('session_mismatch', '当前会话与预期目标不一致或输入框不可见', snap.state);
          }
          if (!snap.state.hasRefer) {
            return Object.assign({ ok: true, code: 'ok', cleared: false }, snap.state);
          }
          const invoked = clearReferSafe(snap.widgets.composeReferView);
          if (!invoked) {
            return fail('helper_error', 'ComposeReferView::OnDelete unavailable', snap.state);
          }
          return { ok: true, invoked: true };
        }, Math.max(1000, deadline - Date.now()));
        if (!first || !first.ok || !first.invoked) return first || fail('helper_error', 'clear_refer failed');
        await sleepMs(80);
        return runOnMain(() => {
          const after = collectStateOnMain();
          if (after.error) return after.error;
          if (!after.state.inputVisible || after.state.sessionWxid !== expectedSession) {
            return fail('session_mismatch', '当前会话与预期目标不一致或输入框不可见', after.state);
          }
          return Object.assign({ ok: true, code: 'ok', cleared: !after.state.hasRefer }, after.state);
        }, Math.max(800, deadline - Date.now()));
      }

      if (action === 'open_chat') {
        const session = typeof req.session === 'string' ? req.session.trim() : '';
        if (!session) return fail('invalid_input', 'Missing session');
        const wantFocus = req.focus !== false;
        const checkCurrentDraft = req.checkCurrentDraft !== false;

        const pre = await runOnMain(() => {
          const snap = collectStateOnMain();
          if (snap.error) return snap.error;
          if (checkCurrentDraft && snap.state.inputVisible && (snap.state.draftText.length > 0 || snap.state.hasRefer)) {
            return fail('unsent_draft', DRAFT_ERROR_MSG, snap.state);
          }
          const alreadyOpen = snap.state.inputVisible && snap.state.sessionWxid === session;
          if (!alreadyOpen) {
            const mv = snap.widgets.masterView;
            if (!mv) return fail('helper_error', 'mmui::ChatMasterView not found');
            const sBuf = Memory.alloc(24);
            const u = Memory.allocUtf8String(session);
            strAssign(sBuf, u, strlenFn(u));
            const nullSp = Memory.alloc(16);
            try {
              selectSessionFn(mv, sBuf, nullSp, 0, 0);
            } finally {
              strDtor(sBuf);
            }
          }
          return { ok: true, alreadyOpen, state: snap.state };
        }, Math.max(1000, deadline - Date.now()));

        if (!pre || !pre.ok) return pre || fail('helper_error', 'open_chat pre-step failed');

        const pollDeadline = Math.min(deadline - 300, Date.now() + 1800);
        let latest = pre.state;
        let ready = pre.alreadyOpen;

        while (!ready) {
          await sleepMs(80);
          const remaining = Math.max(500, deadline - Date.now());
          const step = await runOnMain(() => {
            const snap = collectStateOnMain();
            if (snap.error) return snap.error;
            return { ok: true, state: snap.state };
          }, remaining);
          if (!step || !step.ok) return step || fail('helper_error', 'open_chat poll failed');
          latest = step.state;
          if (latest.inputVisible && latest.sessionWxid === session) {
            ready = true;
            break;
          }
          if (Date.now() >= pollDeadline) break;
        }

        if (!ready) {
          return fail('session_mismatch', '切换会话后目标会话未就绪', latest);
        }

        const postRemaining = Math.max(800, deadline - Date.now());
        return runOnMain(() => {
          const snap = collectStateOnMain();
          if (snap.error) return snap.error;
          if (!snap.state.inputVisible || snap.state.sessionWxid !== session) {
            return fail('session_mismatch', '切换会话后目标会话未就绪', snap.state);
          }
          if (snap.state.draftText.length > 0 || snap.state.hasRefer) {
            return fail('unsent_draft', DRAFT_ERROR_MSG, snap.state);
          }
          if (wantFocus) {
            focusInputFieldSafe(snap.widgets.inputField);
            const focused = collectStateOnMain();
            if (focused.error) return focused.error;
            return Object.assign({ ok: true, code: 'ok' }, focused.state);
          }
          return Object.assign({ ok: true, code: 'ok' }, snap.state);
        }, postRemaining);
      }

      return fail('invalid_input', 'Unsupported action: ' + action);
    },

    drain(maxWaitMs) {
      const limit = Math.max(0, Math.min(30000, Number(maxWaitMs) || 2000));
      if (pendingCallbacks.size === 0) return { drained: true, pending: 0 };
      return new Promise((resolve) => {
        const start = Date.now();
        const iv = setInterval(() => {
          if (pendingCallbacks.size === 0 || Date.now() - start >= limit) {
            clearInterval(iv);
            resolve({ drained: pendingCallbacks.size === 0, pending: pendingCallbacks.size });
          }
        }, 25);
      });
    },
  };
} catch (err) {
  const code = err && typeof err.code === 'string' ? err.code : 'helper_error';
  const error = err && err.error ? err.error : (err && err.message ? err.message : String(err));
  rpc.exports = {
    dispatch() {
      return fail(code, error);
    },
    drain() {
      return { drained: true, pending: 0 };
    },
  };
}
"""


class UiHelperError(Exception):
    def __init__(self, code, error):
        super().__init__(error)
        self.code = code
        self.error = error


def make_error(code, error):
    return {'ok': False, 'code': code, 'error': str(error)}


def resolve_wechat_pid(explicit_pid=None):
    if explicit_pid is not None:
        if not isinstance(explicit_pid, int) or explicit_pid <= 0:
            raise UiHelperError('invalid_input', 'Invalid pid')
        return explicit_pid
    try:
        out = subprocess.check_output(
            ['pgrep', '-f', f'^{re.escape(WECHAT_COMM)}$'],
            stderr=subprocess.DEVNULL,
            text=True,
        )
    except subprocess.CalledProcessError as exc:
        raise UiHelperError('wechat_not_running', 'WeChat process is not running') from exc
    except OSError as exc:
        raise UiHelperError('helper_error', f'Failed to probe WeChat process: {exc}') from exc
    pids = [int(line.strip()) for line in out.splitlines() if line.strip().isdigit()]
    if not pids:
        raise UiHelperError('wechat_not_running', 'WeChat process is not running')
    return pids[0]


def validate_wxid(value, field_name):
    if not isinstance(value, str) or not WXID_RE.match(value.strip()):
        raise UiHelperError('invalid_input', f'Invalid {field_name}')
    return value.strip()


def validate_request(raw):
    if not isinstance(raw, dict):
        raise UiHelperError('invalid_input', 'Request payload must be a JSON object')
    action = raw.get('action')
    if not isinstance(action, str) or action.strip() not in VALID_ACTIONS:
        raise UiHelperError('invalid_input', f'Unsupported action: {action!r}')
    action = action.strip()

    timeout_raw = raw.get('timeoutMs', 5000)
    try:
        timeout_ms = int(timeout_raw)
    except (TypeError, ValueError) as exc:
        raise UiHelperError('invalid_input', 'Invalid timeoutMs') from exc
    timeout_ms = max(1000, min(15000, timeout_ms))

    pid = raw.get('pid')
    if pid is not None and (isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0):
        raise UiHelperError('invalid_input', 'Invalid pid')

    req = {'action': action, 'timeoutMs': timeout_ms, 'pid': pid}

    if action == 'open_chat':
        req['session'] = validate_wxid(raw.get('session'), 'session')
        req['focus'] = bool(raw.get('focus', True))
        req['checkCurrentDraft'] = bool(raw.get('checkCurrentDraft', True))
    elif action in ('focus_input', 'clear_refer'):
        req['expectedSession'] = validate_wxid(raw.get('expectedSession'), 'expectedSession')
    elif action == 'read_input':
        if raw.get('expectedSession') is not None and raw.get('expectedSession') != '':
            req['expectedSession'] = validate_wxid(raw.get('expectedSession'), 'expectedSession')

    return req


def drain_safely(script, pending_result, emit_fn):
    try:
        res = script.exports_sync.drain(DRAIN_INITIAL_MS)
        if isinstance(res, dict) and res.get('drained', True):
            return
    except Exception:
        return
    if emit_fn is not None and pending_result is not None:
        emit_fn(pending_result)
    deadline = time.monotonic() + DRAIN_EXTRA_S
    while time.monotonic() < deadline:
        try:
            res = script.exports_sync.drain(DRAIN_POLL_MS)
        except Exception:
            break
        if not isinstance(res, dict) or res.get('drained', True):
            break


def run_request(raw_request, emit=None):
    req = validate_request(raw_request)
    try:
        import frida
    except ImportError as exc:
        raise UiHelperError('frida_unavailable', f'Frida module unavailable: {exc}') from exc

    pid = resolve_wechat_pid(req['pid'])
    session = script = pending_result = None
    try:
        try:
            session = frida.attach(pid)
        except Exception as exc:
            name = type(exc).__name__
            if name == 'ProcessNotFoundError':
                raise UiHelperError('wechat_not_running', 'WeChat process exited before attach') from exc
            if name == 'PermissionDeniedError':
                raise UiHelperError('frida_unavailable', 'Frida attach permission denied') from exc
            raise UiHelperError('helper_error', f'Frida attach failed: {exc}') from exc

        script = session.create_script(FRIDA_JS)
        script.load()
        payload = {k: v for k, v in req.items() if k != 'pid'}
        reply = script.exports_sync.dispatch(payload)
        if not isinstance(reply, dict) or 'ok' not in reply:
            raise UiHelperError('helper_error', 'Malformed Frida RPC response')
        pending_result = reply
        return reply
    except UiHelperError as exc:
        pending_result = make_error(exc.code, exc.error)
        raise
    except Exception as exc:
        msg = str(exc).splitlines()[0] if str(exc) else type(exc).__name__
        pending_result = make_error('helper_error', msg)
        raise UiHelperError('helper_error', msg) from exc
    finally:
        if script is not None:
            drain_safely(script, pending_result, emit)
            time.sleep(0.05)
            try:
                script.unload()
            except Exception:
                pass
        if session is not None:
            try:
                session.detach()
            except Exception:
                pass


def parse_input(argv, stdin_stream):
    if argv:
        parser = argparse.ArgumentParser(add_help=False)
        parser.add_argument('--action', required=True)
        parser.add_argument('--session', default=None)
        parser.add_argument('--expected-session', dest='expected_session', default=None)
        parser.add_argument('--no-focus', dest='no_focus', action='store_true')
        parser.add_argument('--no-check-current-draft', dest='no_check_current_draft', action='store_true')
        parser.add_argument('--pid', type=int, default=None)
        parser.add_argument('--timeout-ms', dest='timeout_ms', type=int, default=5000)
        try:
            ns = parser.parse_args(argv)
        except SystemExit as exc:
            raise UiHelperError('invalid_input', 'Invalid CLI arguments') from exc
        data = {'action': ns.action, 'timeoutMs': ns.timeout_ms}
        if ns.session is not None:
            data['session'] = ns.session
        if ns.expected_session is not None:
            data['expectedSession'] = ns.expected_session
        if ns.no_focus:
            data['focus'] = False
        if ns.no_check_current_draft:
            data['checkCurrentDraft'] = False
        if ns.pid is not None:
            data['pid'] = ns.pid
        return data

    raw = stdin_stream.read(16385)
    if len(raw) > 16384 or not raw.strip():
        raise UiHelperError('invalid_input', 'Empty or oversized stdin JSON')
    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        raise UiHelperError('invalid_input', 'Invalid JSON payload') from exc


def main(argv=None, stdin_stream=None):
    os.umask(0o077)
    emitted = False

    def emit(obj):
        nonlocal emitted
        if not emitted:
            emitted = True
            print(json.dumps(obj, ensure_ascii=False), flush=True)

    try:
        req = parse_input(
            sys.argv[1:] if argv is None else argv,
            sys.stdin if stdin_stream is None else stdin_stream,
        )
        out = run_request(req, emit=emit)
    except UiHelperError as exc:
        out = make_error(exc.code, exc.error)
    except Exception as exc:
        out = make_error('helper_error', type(exc).__name__)
    emit(out)
    return 0 if out.get('ok') else 1


if __name__ == '__main__':
    sys.exit(main())
