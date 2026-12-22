import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeReceiptOcrIntoExpense, normalizeReceiptOcrResult } from '../src/lib/receipt-ocr.js';
import fs from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const appSource = fs.readFileSync(new URL('../src/App.real.jsx', import.meta.url), 'utf8');

test('收據辨識結果只會預填有效的品項、金額、支援的幣別與日期', () => {
  assert.deepEqual(normalizeReceiptOcrResult({
    description: '全家便利商店',
    originalAmount: '150.5',
    currency: 'jpy',
    category: 'food',
    occurredAt: '2026-08-12T10:30:00+08:00',
  }), {
    description: '全家便利商店',
    originalAmount: 150.5,
    currency: 'JPY',
    category: 'food',
    occurredAt: '2026-08-12T10:30',
  });
});

test('收據日期保留 OCR 回傳的當地鐘面時間，不受執行環境時區影響', () => {
  assert.deepEqual(normalizeReceiptOcrResult({ occurredAt: '2026-08-12T10:30:00+08:00' }), {
    occurredAt: '2026-08-12T10:30',
  });
});

test('收據只有日期沒有時間時，依幣別推導當地即時時間', () => {
  const result = normalizeReceiptOcrResult({
    description: 'Richmond Hotel',
    originalAmount: 1700,
    currency: 'JPY',
    category: 'lodging',
    occurredAt: '2026-09-11',
  });
  assert.equal(result.description, 'Richmond Hotel');
  assert.equal(result.currency, 'JPY');
  assert.match(result.occurredAt, /^2026-09-11T\d{2}:\d{2}$/);
});

test('收據辨識明細包含中文名稱、原文與原幣金額', () => {
  const result = normalizeReceiptOcrResult({
    description: '炉端 KORONAGIRAI',
    originalAmount: 10483,
    currency: 'JPY',
    items: [
      { name: '烤整隻烏賊', originalName: '烏賊姿焼き', amount: 1089, quantity: 1 },
      { name: '大扇貝串', originalName: '大ホタテ串', amount: 1078, quantity: 2 },
    ],
  });
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].name, '烤整隻烏賊');
  assert.equal(result.items[0].originalName, '烏賊姿焼き');
  assert.equal(result.items[0].amount, 1089);
  assert.equal(result.items[0].quantity, 1);
  assert.equal(result.items[1].quantity, 2);
});

test('收據辨識的不可信欄位不覆寫表單', () => {
  assert.deepEqual(normalizeReceiptOcrResult({
    description: ' ', originalAmount: -1, currency: 'BTC', occurredAt: 'not-a-date',
  }), {});
});

test('收據辨識金額接受 OCR 常見的千分位、全形逗號與相容欄位名稱', () => {
  assert.deepEqual(normalizeReceiptOcrResult({ originalAmount: '￥1，161' }), { originalAmount: 1161 });
  assert.deepEqual(normalizeReceiptOcrResult({ originalAmount: '1,700yen' }), { originalAmount: 1700 });
  assert.deepEqual(normalizeReceiptOcrResult({ amount: 'NT$ 1,250.50' }), { originalAmount: 1250.5 });
  assert.deepEqual(normalizeReceiptOcrResult({ originalAmount: '總計 1,161' }), {});
});

test('OCR 回傳的 1161 會直接成為受控金額欄位可顯示的字串值', () => {
  const expense = mergeReceiptOcrIntoExpense({ description: '', originalAmount: '', currency: 'TWD' }, {
    description: '千代田店', originalAmount: 1161, currency: 'JPY', category: 'food', occurredAt: '2019-10-01T08:45',
  });
  assert.deepEqual(expense, {
    description: '千代田店', originalAmount: '1161', currency: 'JPY', category: 'food', occurredAt: '2019-10-01T08:45',
  });
  const renderedAmountInput = renderToStaticMarkup(React.createElement('input', {
    type: 'number', id: 'originalAmount', value: expense.originalAmount, readOnly: true,
  }));
  assert.match(renderedAmountInput, /value="1161"/);
  assert.match(appSource, /value=\{newExpense\.originalAmount\}/);
  assert.match(appSource, /mergeReceiptOcrIntoExpense\(previous, payload\)/);
});

test('主畫面的收據入口是單一相機按鈕，直接呼叫原生圖片選擇器並帶 Firebase 身分憑證呼叫本地 OCR', () => {
  assert.match(appSource, /getIdToken\(\)/);
  assert.match(appSource, /RECEIPT_OCR_ENDPOINT/);
  assert.match(appSource, /normalizeReceiptOcrResult/);
  assert.match(appSource, /'Content-Type': uploadBlob\.type \|\| file\.type/);
  assert.match(appSource, /const startReceiptOcr = useCallback/);
  assert.match(appSource, /receiptOcrInputRef\.current\?\.click\(\)/);
  assert.match(appSource, /id="receipt-ocr-image"/);
  assert.match(appSource, /accept="image\/\*"/);
  assert.match(appSource, /onChange=\{handleReceiptImageSelected\}/);
  assert.match(appSource, /receiptImageFile: file/);
  assert.match(appSource, /isReceiptOcrEntry/);
  assert.match(appSource, /const file = state\.receiptImageFile/);
  assert.match(appSource, /if \(isReceiptOcrEntry\) \{\s*recognizeReceipt\(file\);/);
  assert.match(appSource, /不會自動儲存/);
  assert.doesNotMatch(appSource, /isReceiptPickerOpen/);
  assert.doesNotMatch(appSource, /選擇收據圖片來源/);
});

test('OCR 非同步回應抵達時不會被 modal 初始化的重渲染清空', () => {
  assert.match(appSource, /const initializedModalKeyRef = useRef\(null\)/);
  assert.match(appSource, /if \(initializedModalKeyRef\.current === modalKey\) return;/);
  assert.match(appSource, /initializedModalKeyRef\.current = modalKey;/);
  assert.match(appSource, /initializedModalKeyRef\.current = null;/);
});

test('OCR 回應後會顯示非敏感的金額資料流診斷，供行動裝置追查欄位未預填問題', () => {
  assert.match(appSource, /receiptOcrDiagnostic/);
  assert.match(appSource, /data-testid="receipt-ocr-amount-diagnostic"/);
  assert.match(appSource, /服務回傳：\{receiptOcrDiagnostic\.receivedAmount\}/);
  assert.match(appSource, /解析後：\{receiptOcrDiagnostic\.normalizedAmount\}/);
  assert.match(appSource, /金額欄目前：\{newExpense\.originalAmount/);
  assert.match(appSource, /ocr-trace-2026-08-12-1408/);
});

test('一般新增支出上傳照片不會觸發收據辨識', () => {
  assert.match(appSource, /\{isReceiptOcrEntry \? '拍照／選取收據' : '上傳照片'\}/);
  assert.match(appSource, /\{isReceiptOcrEntry && \(/);
});

test('相機與新增支出收在右下角的展開式操作選單，管理分帳入口位於新增支出的分帳設定內', () => {
  const memberEntry = appSource.indexOf('[管理分帳成員]');
  const sharesLabel = appSource.indexOf('分帳份數');
  const personalEntry = appSource.indexOf('[設為個人記帳]');
  assert.match(appSource, /const \[isQuickActionsOpen, setIsQuickActionsOpen\] = useState\(false\)/);
  assert.match(appSource, /fixed bottom-6 right-5/);
  assert.match(appSource, /isQuickActionsOpen && \(/);
  assert.match(appSource, /setIsQuickActionsOpen\(false\); startReceiptOcr\(\);/);
  assert.match(appSource, /setIsQuickActionsOpen\(false\); startAdd\(\);/);
  assert.match(appSource, /aria-label="關閉新增操作選單"/);
  assert.match(appSource, /event\.key === 'Escape'/);
  assert.match(appSource, /h-14 w-14 items-center justify-center rounded-full text-white shadow-2xl/);
  assert.ok(memberEntry > sharesLabel && memberEntry < personalEntry);
  assert.doesNotMatch(appSource, /<Users className="w-6 h-6" \/>/);
});

test('行李箱設定在新增支出欄位旁，回收桶在分類列最右側', () => {
  const luggageLabel = appSource.indexOf('放入行李箱');
  const luggageManage = appSource.indexOf('管理行李箱', luggageLabel);
  const categoryFilter = appSource.indexOf('aria-label="支出分類篩選"');
  const recycleEntry = appSource.indexOf('aria-label="開啟支出回收桶"', categoryFilter);
  assert.ok(luggageManage > luggageLabel);
  assert.ok(recycleEntry > categoryFilter);
  assert.match(appSource, /ml-auto inline-flex h-11 w-11 items-center justify-center text-primaryColor-700/);
  assert.match(appSource, /aria-label="開啟支出回收桶"[^>]*><Trash2 className="h-5 w-5"/);
  assert.match(appSource, /aria-label="關閉回收桶"><X className="h-6 w-6"/);
});

test('移除照片會清空原生檔案選擇器與預覽，但保留既有圖片的儲存時移除語義', () => {
  assert.match(appSource, /const imageInputRef = useRef\(null\)/);
  assert.match(appSource, /ref=\{imageInputRef\}/);
  assert.match(appSource, /imageInputRef\.current\.value = ''/);
  assert.match(appSource, /setImagePreviewUrl\(''\)/);
  assert.match(appSource, /setRemoveExistingImage\(Boolean\(newExpense\.imageUrl \|\| newExpense\.imageDataUrl\)\)/);
});

test('所有支出以左滑移至回收桶，保留編輯但不顯示每筆垃圾桶按鈕', () => {
  const expenseListSource = appSource.slice(appSource.indexOf('const ExpenseList = memo'));
  assert.match(expenseListSource, /<SwipeDeleteRow\s+key=\{exp\.id\}\s+label=\{`左滑移至回收桶：\$\{exp\.description\}`\}/);
  assert.match(expenseListSource, /onDelete=\{\(\) => deleteExpense\(exp\)\}/);
  assert.match(expenseListSource, /disabled=\{isLoading \|\| isReadOnly\}/);
  assert.doesNotMatch(expenseListSource, /aria-label="刪除支出"/);
});

test('收據辨識進行時顯示鎖定遮罩且不可操作', () => {
  assert.match(appSource, /const \[isReceiptOcrLoading, setIsReceiptOcrLoading\] = useState\(false\)/);
  assert.match(appSource, /const \[isReceiptScanning, setIsReceiptScanning\] = useState\(false\)/);
  assert.match(appSource, /data-testid="receipt-ocr-global-loading-overlay"/);
  assert.match(appSource, /setIsReceiptScanning\(true\)/);
  assert.match(appSource, /setIsReceiptScanning\?\.\(false\)/);
});


test('品項折扣與實付金額一起進入表單並可序列化儲存', () => {
  const ocr = {
    originalAmount: 7500,
    currency: 'KRW',
    items: [
      { name: '優格', originalName: '요거트', amount: 4900, quantity: 1 },
      { name: '可樂', originalName: '콜라', amount: '₩2,600', quantity: 2,
        grossAmount: '5,200원', discounts: [{ label: ' 買一送一 (1+1) ', amount: '2,600' }] },
    ],
  };
  const fields = mergeReceiptOcrIntoExpense({}, ocr);
  const saved = JSON.parse(JSON.stringify({ items: fields.items }));
  assert.deepEqual(saved.items, [
    { name: '優格', originalName: '요거트', amount: 4900, quantity: 1 },
    { name: '可樂', originalName: '콜라', amount: 2600, quantity: 2,
      grossAmount: 5200, discounts: [{ label: '買一送一 (1+1)', amount: 2600 }] },
  ]);
  assert.equal(fields.originalAmount, '7500');
});

test('保留全額折抵品項並清除無法核對的折扣欄位', () => {
  const result = normalizeReceiptOcrResult({
    items: [
      { name: '全額折抵', amount: 0, grossAmount: 100, discounts: [{ label: '優惠', amount: 100 }] },
      { name: '不可核對', amount: 200, grossAmount: 300, discounts: [{ label: '優惠', amount: 50 }] },
    ],
  });
  assert.deepEqual(result.items, [
    { name: '全額折抵', originalName: '', amount: 0, quantity: 1,
      grossAmount: 100, discounts: [{ label: '優惠', amount: 100 }] },
    { name: '不可核對', originalName: '', amount: 200, quantity: 1 },
  ]);
});

test('辨識金額保留小數並接受 OCR 千分位和空格', () => {
  for (const amount of ['6. 200', '6, 200', '6.200', '6,200', '6． 200', '6， 200', '6.\u00a0200']) {
    for (const [currency, formatted] of [['KRW', '₩' + amount], ['JPY', '￥' + amount], ['USD', 'USD ' + amount]]) {
      assert.deepEqual(normalizeReceiptOcrResult({ currency, originalAmount: formatted }), {
        currency, originalAmount: 6200,
      });
    }
  }
  for (const [originalAmount, expected] of [['6.20', 6.2], ['USD 1. 234.50', 1234.5], ['1,234.50', 1234.5]]) {
    assert.equal(normalizeReceiptOcrResult({ originalAmount }).originalAmount, expected);
  }
  assert.equal(normalizeReceiptOcrResult({ originalAmount: '6, 20' }).originalAmount, undefined);
});
