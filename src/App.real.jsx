import React, { useState, useEffect, useCallback, useMemo, useRef, memo } from 'react';
import { initializeApp, getApp, getApps } from 'firebase/app';
import {
  getAuth,
  initializeAuth,
  indexedDBLocalPersistence,
  browserLocalPersistence,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signInAnonymously,
  signOut,
  updateProfile,
} from 'firebase/auth';
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  collection,
  doc,
  setDoc,
  getDoc,
  getDocFromServer,
  getDocFromCache,
  getDocs,
  getDocsFromServer,
  getDocsFromCache,
  updateDoc,
  deleteDoc,
  onSnapshot,
  query,
  where,
  limit,
  writeBatch,
  runTransaction,
  serverTimestamp,
  arrayUnion,
  arrayRemove,
  deleteField,
} from 'firebase/firestore';
import { getOfflineSyncStatus } from './lib/offline-sync-status.js';
import { createTaxRefund, getTaxRefundProfileByCountry, pendingTaxRefundTotalInTWD, TAX_REFUND_PROFILES } from './lib/tax-refund.js';
import {
  buildGroupBookList,
  createNewGroupBook,
  isViewingOwnGroupBook,
  mergeGroupBookSnapshot,
  renameGroupBookInList,
} from './lib/group-books.js';
import {
  canDeleteGroupBook,
  createGroupDeletionConfirmationSteps,
  createGroupDeletionPlan,
  deleteGroupBookDataThenCleanup,
} from './lib/group-deletion.js';
import { createTimedMessageController } from './lib/transient-message.js';
import {
  EXPENSE_CATEGORIES,
  EXPENSE_CATEGORY_OPTIONS,
  inferExpenseCategory,
  normalizeExpenseCategory,
  toggleExpenseCategoryFilter,
  filterExpensesByCategory,
} from './lib/expense-categories.js';
import { expenseTimestampToDate, findDuplicateExpenses } from './lib/duplicate-expenses.js';
import { calculateBalances as calculateBalancesImpl, calculateSettlements as calculateSettlementsImpl } from './lib/settlement.js';
import { normalizeFrankfurterRates } from './lib/currency.js';
import { formatExpenseDateTimeLocal, parseExpenseDateTimeLocal } from './lib/expense-date-time.js';
import {
  buildLuggageDeletionPlan,
  createLuggageItem,
  getExpenseLuggageId,
  groupTaxRefundExpensesByLuggage,
  normalizeLuggageList,
} from './lib/luggage.js';
import {
  buildExpiredRecycleBinCleanupPlan,
  createRecycleBinRecord,
  sortRecycleBinRecordsNewestFirst,
} from './lib/expense-recycle-bin.js';
import { shouldTriggerSwipeDelete } from './lib/swipe-delete.js';
import { normalizeReceiptDiscounts, normalizeReceiptOcrResult, mergeReceiptOcrIntoExpense, receiptDiscountBreakdown, receiptOcrReviewMessage } from './lib/receipt-ocr.js';
import { buildExpenseMemberList, expenseMemberDisplayName } from './lib/expense-members.js';
import { commitSettlementOnce } from './lib/settlement-write.js';
import { readLastGroupBook, rememberGroupBook, restoreLastGroupBook, manualBookUrl } from './lib/last-group-book.js';
import { leaveGroupBook } from './lib/leave-group-book.js';
import { copyShareUrl, ensureGroupShortCode, generateShortCode, resolveShareCode, shareLinkUrl } from './lib/group-share-link.js';
import { createOcrRequest, ocrResponseError } from './lib/ocr-request.js';
import { createExpenseImagePath, isGroupImagePath, deleteImageIfPresent, finalizeExpenseImageWrite, deleteRecordsWithImages } from './lib/expense-images.js';
import { splitExpenseItems } from './lib/expense-item-split.js';
import { HARDCODED_DEFAULT_RATES, applyShareOverrides, buildExpenseRecord, defaultShares, validateExpenseRecord } from './lib/expense-record.js';
import { computeItemSplits, isSettlement, migrateExpenseIdentity, resolveExpenseConversion, validatePayers, getSearchSpendingSummary, matchesSearchKeyword } from './lib/expense-math.js';
// 注意：icon 元件（CircleDollarSign / Trash2 / Plus / ...）由下方 CDN 程式碼內聯 SVG 定義，
// 避免 lucide-react 跟內聯 SVG 撞名。

// --- Firebase 設定（從 CDN 版 hardcode，沿用同一份，避免 query 跑到 default-app-id）---
const appId = 'YOUR_APP_ID';
const SELF_PAYER_KEY = '__self__';
const RECEIPT_OCR_ENDPOINT = import.meta.env.VITE_RECEIPT_OCR_ENDPOINT || 'https://receipt-ocr.twei-ha.com/v1/receipts:parse';

function ItemDiscountDetails({ item, currency }) {
    if (!Array.isArray(item.discounts) || !item.discounts.length) return null;
    return (
        <div className="mt-1 space-y-0.5 text-xs">
            <div className="text-gray-600">原價 {currency} {Number(item.grossAmount).toLocaleString('zh-TW')}</div>
            {item.discounts.map((discount, index) => (
                <div key={index} className="text-red-700">
                    {discount.label} −{currency} {Number(discount.amount).toLocaleString('zh-TW')}
                </div>
            ))}
        </div>
    );
}

function ReceiptDiscountDetails({ breakdown, currency, showPaid = true }) {
    if (!breakdown) return null;
    const format = amount => currency + ' ' + amount.toLocaleString('zh-TW', { maximumFractionDigits: 2 });
    return (
        <dl aria-label="整張收據折抵" className="my-1 space-y-0.5 text-xs">
            <div className="flex max-w-60 justify-between gap-3 text-gray-600">
                <dt>原價</dt>
                <dd className="shrink-0">{format(breakdown.grossAmount)}</dd>
            </div>
            {breakdown.discounts.map((entry, index) => (
                <div key={index} className="flex max-w-60 justify-between gap-3 text-red-700">
                    <dt>{entry.label}</dt>
                    <dd className="shrink-0">−{format(entry.amount)}</dd>
                </div>
            ))}
            {showPaid && (
                <div className="flex max-w-60 justify-between gap-3 font-semibold text-gray-800">
                    <dt>實付</dt>
                    <dd className="shrink-0">{format(breakdown.paidAmount)}</dd>
                </div>
            )}
        </dl>
    );
}

function SwipeDeleteRow({ children, onDelete, disabled = false, label }) {
  const contentRef = useRef(null);
  const actionRef = useRef(null);
  const dragRef = useRef(null);
  const didSwipeRef = useRef(false);

  const resetPosition = useCallback(() => {
    const element = contentRef.current;
    if (element) element.style.transform = 'translateX(0)';
    if (actionRef.current) actionRef.current.style.opacity = '0';
  }, []);

  const handlePointerDown = useCallback((event) => {
    if (disabled || event.pointerType === 'mouse' || event.target.closest('button, input, select, textarea, a')) return;
    dragRef.current = { id: event.pointerId, startX: event.clientX, startY: event.clientY, startedAt: Date.now(), active: false };
  }, [disabled]);

  const handlePointerMove = useCallback((event) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== event.pointerId) return;
    const xDistance = event.clientX - drag.startX;
    if (!drag.active) {
      // Directional intent is decided by actual leftward progress, not the
      // angle. A natural one-handed swipe on iPhone is often diagonal, and
      // comparing X/Y made those swipes get treated as page scrolling.
      if (xDistance >= 0) return;
      if (Math.abs(xDistance) < 8) return;
      drag.active = true;
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    const dampedDistance = Math.max(-112, Math.min(0, xDistance * 0.85));
    if (contentRef.current) contentRef.current.style.transform = `translateX(${dampedDistance}px)`;
    if (actionRef.current) actionRef.current.style.opacity = dampedDistance < -1 ? '1' : '0';
    event.preventDefault();
  }, []);

  const handlePointerEnd = useCallback((event) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== event.pointerId) return;
    dragRef.current = null;
    if (!drag.active) return;
    const distance = event.clientX - drag.startX;
    didSwipeRef.current = true;
    window.setTimeout(() => { didSwipeRef.current = false; }, 0);
    if (shouldTriggerSwipeDelete({ distance, durationMs: Date.now() - drag.startedAt })) onDelete();
    resetPosition();
  }, [onDelete, resetPosition]);

  return (
    <div
      className="swipe-delete-row"
      aria-label={label}
      tabIndex={disabled ? -1 : 0}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={() => { dragRef.current = null; resetPosition(); }}
      onKeyDown={(event) => {
        if (!disabled && (event.key === 'Delete' || event.key === 'Backspace')) {
          event.preventDefault();
          onDelete();
        }
      }}
    >
      <div ref={actionRef} className="swipe-delete-row__action" aria-hidden="true">刪除</div>
      <div
        ref={contentRef}
        className="swipe-delete-row__content"
        onClick={(event) => { if (didSwipeRef.current) event.preventDefault(); }}
      >
        {children}
      </div>
    </div>
  );
}
const firebaseConfig = {
  apiKey: "AIzaSyB8l7Od781kGHyI9pXMLBXvzt7NuuIyq8c",
  authDomain: "splite-expense-tracker.firebaseapp.com",
  projectId: "splite-expense-tracker",
  storageBucket: "splite-expense-tracker.firebasestorage.app",
  messagingSenderId: "425612895494",
  appId: "1:425612895494:web:b5889f1d83cafb41d7ea87",
  measurementId: "G-FVS0WSGZD9",
};

let _firebaseApp = null;
let _firestore = null;
let _authInstance = null;
const AUTH_BOOTSTRAP_STORAGE_KEY = 'split-expense-auth-bootstrap-v1';

function readCachedSignedInUser() {
    try {
        const cached = JSON.parse(window.localStorage.getItem(AUTH_BOOTSTRAP_STORAGE_KEY) || 'null');
        return cached && typeof cached.uid === 'string' && cached.uid ? cached : null;
    } catch (_error) {
        return null;
    }
}

function cacheSignedInUser(user, { collectionId = user?.uid, shortCode = null, ownShortCode = null } = {}) {
    try {
        // Anonymous credentials are intentionally excluded: a stale guest must
        // never be mistaken for a signed-in account during an offline launch.
        if (user?.uid && !user.isAnonymous) {
            window.localStorage.setItem(AUTH_BOOTSTRAP_STORAGE_KEY, JSON.stringify({
                uid: user.uid,
                collectionId: collectionId || user.uid,
                shortCode: shortCode || null,
                ownShortCode: ownShortCode || null,
            }));
        } else {
            window.localStorage.removeItem(AUTH_BOOTSTRAP_STORAGE_KEY);
        }
    } catch (_error) {
        // localStorage can be unavailable in private/locked-down contexts.
    }
}

function clearCachedSignedInUser() {
    try {
        window.localStorage.removeItem(AUTH_BOOTSTRAP_STORAGE_KEY);
    } catch (_error) {
        // Nothing to clear when storage is unavailable.
    }
}

// This runs while App is rendering, before React commits its first frame.  A
// bare root URL is the signed-in user's entry point, so canonicalize it from
// the previously verified local session instead of rendering the root book and
// waiting for Firebase Auth to restore (which can take ~30 seconds offline in
// Safari). An explicit /g link is only bootstrapped when it is the exact
// previously verified own-book URL; other links may belong to a shared book.
function canonicalizeCachedOwnBookUrl() {
    if (typeof window === 'undefined') return null;

    const url = new URL(window.location.href);
    const requestedShortCode = url.pathname.match(/\/g\/([^/?#]+)/)?.[1] || null;
    const isBareRootRequest = !requestedShortCode && !url.searchParams.has('shareId');
    const cachedSignedInUser = readCachedSignedInUser();
    if (!cachedSignedInUser?.ownShortCode) return null;
    if (requestedShortCode) {
        return requestedShortCode === cachedSignedInUser.ownShortCode
            ? cachedSignedInUser
            : null;
    }
    if (!isBareRootRequest) return null;

    // Do not turn a normal launch into an explicit own-book link before Auth
    // has a chance to restore the last manually selected book.
    const lastBook = readLastGroupBook(cachedSignedInUser.uid);
    if (lastBook && lastBook !== cachedSignedInUser.uid) return null;

    const ownBookUrl = new URL(url.toString());
    ownBookUrl.pathname = `/g/${cachedSignedInUser.ownShortCode}`;
    window.history.replaceState(null, '', ownBookUrl.toString());
    return cachedSignedInUser;
}

function getFirebaseApp() {
    if (!_firebaseApp) {
        _firebaseApp = getApps().length ? getApp() : initializeApp(firebaseConfig);
    }
    return _firebaseApp;
}

function getFirebaseAuthWithPersistentCache(app) {
    if (_authInstance) return _authInstance;
    try {
        // Make Safari's durable stores explicit. IndexedDB is preferred for
        // offline reloads, with localStorage as the supported fallback.
        _authInstance = initializeAuth(app, {
            persistence: [indexedDBLocalPersistence, browserLocalPersistence],
        });
    } catch (_error) {
        // Firebase may already have initialized Auth through another bundle.
        _authInstance = getAuth(app);
    }
    return _authInstance;
}

function getFirestoreWithPersistentCache(app) {
    if (_firestore) return _firestore;

    // Firestore owns the offline write queue: local writes are visible to
    // listeners immediately and the SDK syncs them when connectivity returns.
    if (typeof indexedDB === 'undefined') {
        _firestore = getFirestore(app);
        return _firestore;
    }
    try {
        _firestore = initializeFirestore(app, {
            // Safari's page restore can be reported as a second active tab by
            // the multi-tab coordinator, which then duplicates Firestore
            // listen targets. This app only needs durable offline storage, so
            // retain IndexedDB while keeping its listeners single-tab.
            localCache: persistentLocalCache(),
        });
    } catch (error) {
        // Private/locked-down browsers can reject IndexedDB. Keep online use working.
        console.warn('無法啟用 Firestore 離線快取，將使用記憶體快取：', error);
        _firestore = getFirestore(app);
    }
    return _firestore;
}

let _storagePromise = null;
async function _getStorage() {
    if (!_storagePromise) {
        _storagePromise = (async () => {
            const { getStorage, ref: storageRef, uploadBytes, getDownloadURL, deleteObject } = await import('firebase/storage');
            return { getStorage, storageRef, uploadBytes, getDownloadURL, deleteObject };
        })();
    }
    return _storagePromise;
}

async function removeReceiptImage(path) {
    const { getStorage, storageRef, deleteObject } = await _getStorage();
    await deleteImageIfPresent(p => deleteObject(storageRef(getStorage(getFirebaseApp()), p)), path);
}

        
        
        // 注意：GEMINI_API_KEY 已在頂層的純 JS 區塊中定義，可以直接訪問
        // serverTimestamp 已在外層 import / alias 過，這裡不重複宣告
        
		const getGroupExpensesPath = (groupId) =>
		  `artifacts/${appId}/groups/${groupId}/expenses`;

		const getGroupRecycleBinPath = (groupId) =>
		  `artifacts/${appId}/groups/${groupId}/expense-recycle-bin`;

		const getGroupMembersDocPath = (groupId) =>
		  `artifacts/${appId}/groups/${groupId}/settings/members`;

		const getGroupLuggageDocPath = (groupId) =>
		  `artifacts/${appId}/groups/${groupId}/settings/luggage`;


        // --- 匯率設定 (預設值作為備用) ---
        const PERMANENT_RATES_CACHE_KEY = "frankfurterPermanentExchangeRatesV2";
        // ✨ NEW: 定義記憶最後一次使用幣別的 Key
        const LAST_EXPENSE_CURRENCY_KEY = "lastExpenseCurrency";

        // ✨ MODIFIED: 嘗試從持久化快取讀取預設值
        let DEFAULT_EXCHANGE_RATES = (function() {
            try {
                const cachedRates = localStorage.getItem(PERMANENT_RATES_CACHE_KEY);
                if (cachedRates) {
                    return JSON.parse(cachedRates);
                }
            } catch (e) {
                console.warn("⚠ 讀取持久化匯率快取失敗，使用硬編碼預設值。", e);
            }
            return HARDCODED_DEFAULT_RATES;
        })();
		
		// --- 國家 -> 貨幣 對照表（給 GPS 用） ---
		const COUNTRY_CURRENCY_MAP = {
			TW: 'TWD',
			CN: 'CNY',
			HK: 'HKD',
			US: 'USD',
			CA: 'CAD',
			AU: 'AUD',
			JP: 'JPY',
			KR: 'KRW',
			TH: 'THB',
			VN: 'VND',
			ID: 'IDR',
			NO: 'NOK',
			// 歐洲常見國家 -> 歐元
			FR: 'EUR',
			DE: 'EUR',
			ES: 'EUR',
			IT: 'EUR',
			NL: 'EUR',
			BE: 'EUR',
			PT: 'EUR',
		};
		
        const CURRENCIES = Object.keys(HARDCODED_DEFAULT_RATES); // 幣別列表仍使用硬編碼的 Key
        const DEFAULT_CURRENCY = 'TWD';

		// --- 匯率獲取函式：每次啟動都更新，快取只作為離線備援 ---
		const fetchExchangeRates = async () => {
			const CACHE_KEY = "frankfurterExchangeRatesCacheV2";
			const CACHE_TIME_KEY = "frankfurterExchangeRatesCacheTimeV2";

			// 每次 App 啟動皆向 Frankfurter 取得最新資料。
			const quotes = CURRENCIES.filter(code => code !== DEFAULT_CURRENCY).join(',');
			const API_URL = `https://api.frankfurter.dev/v2/rates?base=${DEFAULT_CURRENCY}&quotes=${quotes}`;

			try {
				const res = await fetch(API_URL);
				if (!res.ok) throw new Error("API 回應錯誤");

				const data = await res.json();
				const processedRates = normalizeFrankfurterRates(
					data,
					CURRENCIES,
					HARDCODED_DEFAULT_RATES,
				);

				const now = Date.now();

				// 寫入 Cache，供下次離線啟動備援。
				try {
					localStorage.setItem(CACHE_KEY, JSON.stringify(processedRates));
					localStorage.setItem(CACHE_TIME_KEY, now.toString());
                    // ✨ NEW: 寫入永久備用快取
                    localStorage.setItem(PERMANENT_RATES_CACHE_KEY, JSON.stringify(processedRates));
                    // 更新全域 DEFAULT_EXCHANGE_RATES 變數
                    DEFAULT_EXCHANGE_RATES = processedRates;
				} catch (err) {
					console.warn("⚠️ 無法寫入快取（可能是無痕模式）", err);
				}

				console.log("🌐 已抓取最新匯率", processedRates);

				return {
					rates: processedRates,
					lastUpdate: now
				};

			} catch (err) {
				console.error("❌ 抓取匯率失敗，使用預設匯率", err);
				let fallbackRates = DEFAULT_EXCHANGE_RATES;
				let fallbackTime = null;

				try {
					const cachedRates = localStorage.getItem(CACHE_KEY);
					const cachedTime = Number(localStorage.getItem(CACHE_TIME_KEY));
					if (cachedRates) fallbackRates = JSON.parse(cachedRates);
					if (Number.isFinite(cachedTime) && cachedTime > 0) fallbackTime = cachedTime;
				} catch (cacheError) {
					console.warn("⚠ 讀取匯率快取失敗，使用預設匯率。", cacheError);
				}

				return {
					rates: fallbackRates,
					lastUpdate: fallbackTime
				};
			}
		};

        const shareCodeQueries = (db, readDocs = getDocs) => {
            const find = async (kind, code) => {
                const ref = collection(db, `artifacts/${appId}/${kind}`);
                const snapshot = await readDocs(query(ref, where('shortCode', '==', code), limit(1)));
                return snapshot.docs[0]?.id || null;
            };
            return {
                findUser: code => find('users', code),
                findGroup: code => find('groups', code),
            };
        };


        // --- 內聯 SVG 圖標元件 (Lucide 樣式) ---
        const IconProps = {
            stroke: "currentColor",
            strokeWidth: 2,
            strokeLinecap: "round",
            strokeLinejoin: "round",
            fill: "none",
        };
        
        const CircleDollarSign = (props) =>
		  <svg {...props} {...IconProps} viewBox="0 0 24 24">
			<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
			<polyline points="14 2 14 8 20 8"/>
			<line x1="16" x2="8" y1="13" y2="13"/>
			<line x1="16" x2="8" y1="17" y2="17"/>
			<line x1="10" x2="8" y1="9" y2="9"/>
		  </svg>;
        const Trash2 = (props) => <svg {...props} {...IconProps} viewBox="0 0 24 24"><path d="M3 6h18"></path><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>;
        const Plus = (props) => <svg {...props} {...IconProps} viewBox="0 0 24 24"><path d="M12 5v14"></path><path d="M5 12h14"></path></svg>;
        const Minus = (props) => <svg {...props} {...IconProps} viewBox="0 0 24 24"><path d="M5 12h14"></path></svg>;
        const Users = (props) => <svg {...props} {...IconProps} viewBox="0 0 24 24"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M22 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path></svg>;
        const X = (props) => <svg {...props} {...IconProps} viewBox="0 0 24 24"><path d="M18 6 6 18"></path><path d="m6 6 12 12"></path></svg>;
        const CircleCheck = (props) => <svg {...props} {...IconProps} viewBox="0 0 24 24"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14 9 11"></polyline></svg>;
        const Pencil = (props) => <svg {...props} {...IconProps} viewBox="0 0 24 24"><path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path></svg>;
        const UserPlus = (props) => <svg {...props} {...IconProps} viewBox="0 0 24 24"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><line x1="19" x2="19" y1="8" y2="14"></line><line x1="16" x2="22" y1="11" y2="11"></line></svg>;
        const UserMinus = (props) => <svg {...props} {...IconProps} viewBox="0 0 24 24"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><line x1="22" x2="16" y1="11" y2="11"></line></svg>;
        const LogOut = (props) => <svg {...props} {...IconProps} viewBox="0 0 24 24"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path><polyline points="16 17 21 12 16 7"></polyline><line x1="21" x2="9" y1="12" y2="12"></line></svg>;
        const RefreshCw = (props) => <svg {...props} {...IconProps} viewBox="0 0 24 24"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.76 2.91L3 8"></path><path d="M3 3v5h5"></path><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.76-2.91L21 16"></path><path d="M21 21v-5h-5"></path></svg>;
        const Share2 = (props) => <svg {...props} {...IconProps} viewBox="0 0 24 24"><circle cx="18" cy="5" r="3"></circle><circle cx="6" cy="12" r="3"></circle><circle cx="18" cy="19" r="3"></circle><line x1="8.59" x2="15.42" y1="13.51" y2="17.49"></line><line x1="15.42" x2="8.59" y1="6.51" y2="10.49"></line></svg>;
        // ✨ NEW: 放大鏡圖標 (Search)
        const Search = (props) => <svg {...props} {...IconProps} viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"></circle><line x1="21" x2="16.65" y1="21" y2="16.65"></line></svg>;
        // ✨ NEW: 錢包圖標 (Wallet) — 給每人花費區塊用
        const Wallet = (props) => <svg {...props} {...IconProps} viewBox="0 0 24 24"><path d="M21 12V7H5a2 2 0 0 1 0-4h14v4"/><path d="M3 5v14a2 2 0 0 0 2 2h16v-5"/><path d="M18 12a2 2 0 0 0 0 4h4v-4Z"/></svg>;
        // ✨ NEW: 皇冠圖標 (Crown) — 給最高花費者用
        const Crown = (props) => <svg {...props} {...IconProps} viewBox="0 0 24 24"><path d="M11.562 3.266a.5.5 0 0 1 .876 0L15.39 8.87a1 1 0 0 0 1.516.294L21.183 5.5a.5.5 0 0 1 .798.519l-2.834 10.246a1 1 0 0 1-.956.734H5.81a1 1 0 0 1-.957-.734L2.02 6.02a.5.5 0 0 1 .798-.519l4.276 3.664a1 1 0 0 0 1.516-.294z"/><path d="M5 21h14"/></svg>;
        // --- 圖標元件結束 ---

        /**
         * 創建或更新 Firestore 公共 Profile
         */
        const createOrUpdatePublicProfile = async (db, uid, displayName, email) => {
            if (!db || !uid || !displayName) return;
            const profileDocPath = `artifacts/${appId}/public_profiles/${uid}`;
            try {
                await setDoc(doc(db, profileDocPath), {
                    displayName: displayName,
                    email: email,
                    uid: uid,
                }, { merge: true });
            } catch (e) {
                console.error("Error creating/updating public profile:", e);
            }
        };
        
        const MOTION_EXIT_MS = 250;
        const waitForMotionExit = (duration) => new Promise(resolve => window.setTimeout(resolve, duration));

        // Keep the DOM mounted through the exit transition so closing a dialog never teleports away.
        const useAnimatedPresence = (isOpen, duration = MOTION_EXIT_MS) => {
            const [isPresent, setIsPresent] = useState(isOpen);
            const [isEntering, setIsEntering] = useState(isOpen);
            const [isExiting, setIsExiting] = useState(false);

            useEffect(() => {
                let frame;
                let timer;
                let exitTimer;
                if (isOpen) {
                    timer = window.setTimeout(() => {
                        setIsPresent(true);
                        setIsExiting(false);
                        setIsEntering(true);
                        // Mount in the initial state, then transition on the next frame.
                        // This works in Safari/WebKit too, unlike relying only on @starting-style.
                        frame = window.requestAnimationFrame(() => setIsEntering(false));
                    }, 0);
                } else if (isPresent) {
                    timer = window.setTimeout(() => {
                        setIsEntering(false);
                        setIsExiting(true);
                        exitTimer = window.setTimeout(() => setIsPresent(false), duration);
                    }, 0);
                }
                return () => {
                    window.clearTimeout(timer);
                    window.cancelAnimationFrame(frame);
                    window.clearTimeout(exitTimer);
                };
            }, [isOpen, isPresent, duration]);

            return { isPresent, isEntering, isExiting };
        };

        const AnimatedModalFrame = ({ isOpen, onClose, children, contentClassName = '', ariaLabel }) => {
            const { isPresent, isEntering, isExiting } = useAnimatedPresence(isOpen);

            useEffect(() => {
                if (!isPresent || !isOpen) return undefined;
                const handleKeyDown = (event) => {
                    if (event.key === 'Escape') onClose();
                };
                window.addEventListener('keydown', handleKeyDown);
                return () => window.removeEventListener('keydown', handleKeyDown);
            }, [isPresent, isOpen, onClose]);

            if (!isPresent) return null;
            return (
                <div
                    className={`app-modal-backdrop ${isEntering ? 'app-modal-backdrop--enter' : ''} ${isExiting ? 'app-modal-backdrop--exit' : ''}`}
                    onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
                >
                    <div role="dialog" aria-modal="true" aria-label={ariaLabel} className={`app-modal-surface ${isEntering ? 'app-modal-surface--enter' : ''} ${isExiting ? 'app-modal-surface--exit' : ''} ${contentClassName}`}>
                        {children}
                    </div>
                </div>
            );
        };

        const AnimatedToast = ({ message }) => {
            const { isPresent, isEntering, isExiting } = useAnimatedPresence(Boolean(message), 250);
            const [lastMessage, setLastMessage] = useState(message);
            useEffect(() => {
                if (message) window.setTimeout(() => setLastMessage(message), 0);
            }, [message]);
            if (!isPresent) return null;
            return <div className={`app-toast ${isEntering ? 'app-toast--enter' : ''} ${isExiting ? 'app-toast--exit' : ''}`} role="status"><p className="font-semibold text-sm">{lastMessage}</p></div>;
        };

        const AnimatedPopover = ({ isOpen, children, className = '' }) => {
            const { isPresent, isEntering, isExiting } = useAnimatedPresence(isOpen, 180);
            if (!isPresent) return null;
            return <div className={`app-popover ${isEntering ? 'app-popover--enter' : ''} ${isExiting ? 'app-popover--exit' : ''} ${className}`}>{children}</div>;
        };

        /**
         * 通用確認提示 Modal
         */
        const ConfirmationModal = memo(({ isOpen, onClose, onConfirm, title, message, confirmText, confirmColor = 'red' }) => {
            const colorClass =
                confirmColor === 'green'
                    ? 'bg-green-600 hover:bg-green-700'
                    : 'bg-red-600 hover:bg-red-700';

            return (
                <AnimatedModalFrame isOpen={isOpen} onClose={onClose} ariaLabel={title} contentClassName="w-full max-w-sm rounded-xl bg-white shadow-2xl">
                        <div className="p-6">
                            <h3 className="text-xl font-bold text-gray-800 mb-4">{title}</h3>
                            <p className="text-gray-600 mb-6">{message}</p>
                            <div className="flex justify-end space-x-3">
                                <button
                                    onClick={onClose}
                                    className="px-4 py-2 rounded-full text-gray-700 bg-gray-200 hover:bg-gray-300 transition font-semibold"
                                >
                                    取消
                                </button>
                                <button
                                    onClick={onConfirm}
                                    className={`px-4 py-2 rounded-full text-white font-semibold transition duration-150 shadow-md ${colorClass}`}
                                >
                                    {confirmText}
                                </button>
                            </div>
                        </div>
                </AnimatedModalFrame>
            );
        });

        /**
         * 認證模態視窗
         */
        const AuthModal = memo(({ auth, db, setToastMessage, isOpen, onClose }) => { // MODIFIED: 接受控制屬性
            const [email, setEmail] = useState('');
            const [password, setPassword] = useState('');
            const [nickname, setNickname] = useState('');
            const [isLogin, setIsLogin] = useState(true);
            const [isLoading, setIsLoading] = useState(false);

            if (!isOpen) return null; // NEW: 檢查是否開啟

            const handleSubmit = async (e) => {
                e.preventDefault();
                setIsLoading(true);

                if (!email || !password || (!isLogin && !nickname)) {
                    setToastMessage('❌ 請輸入所有必填欄位。'); 
                    setIsLoading(false);
                    return;
                }

                try {
                    let userCredential;
                    let finalDisplayName = nickname.trim();

                    if (isLogin) {
                        userCredential = await signInWithEmailAndPassword(auth, email, password);
                        finalDisplayName = userCredential.user.displayName || email;
                    } else {
                        userCredential = await createUserWithEmailAndPassword(auth, email, password);
                        await updateProfile(userCredential.user, {
                            displayName: finalDisplayName
                        });
                    }
                    
                    if (db) {
                        await createOrUpdatePublicProfile(db, userCredential.user.uid, finalDisplayName, email);
                    }
                    
                    setToastMessage(`✅ 登入成功！歡迎 ${finalDisplayName}。`);
                    onClose(); // MODIFIED: 成功後關閉 Modal

                } catch (e) {
                    console.error("Auth error:", e.code, e.message);
                    let displayError = e.message;
                    if (e.code === 'auth/email-already-in-use') {
                        displayError = '該電子郵件已被註冊，請直接登入或使用不同郵件。';
                    } else if (e.code === 'auth/invalid-email') {
                        displayError = '無效的電子郵件格式。';
                    } else if (e.code === 'auth/wrong-password' || e.code === 'auth/user-not-found') {
                        displayError = '電子郵件或密碼錯誤。';
                    } else if (e.code === 'auth/weak-password') {
                        displayError = '密碼強度不足，請使用至少 6 個字元。';
                    }
                    setToastMessage(`❌ 登入/註冊失敗: ${displayError}`); 

                } finally {
                    setIsLoading(false);
                }
            };

            return (
                <div className="fixed inset-0 bg-gray-900 bg-opacity-95 flex items-center justify-center p-4 z-50 force-gpu">
                    <div className="bg-white rounded-xl w-full max-w-md shadow-2xl p-6 sm:p-8 force-gpu relative">
                        <button onClick={onClose} className="absolute top-4 right-4 p-1 rounded-full hover:bg-gray-100 text-gray-600 transition hover:scale-110 transform">
                            <X className="w-6 h-6" />
                        </button>
                        <h3 className="text-3xl font-bold text-primaryColor-600 text-center mb-6">
                            {isLogin ? '登入紀錄簿' : '註冊新帳號'}
                        </h3>
                        {/* 移除原本的錯誤訊息顯示區塊 */}

                        <form onSubmit={handleSubmit} className="space-y-4">
                            {!isLogin && (
                                <div>
                                    <label htmlFor="nickname" className="block text-sm font-medium text-gray-700">暱稱 (顯示名稱)</label>
                                    <input
                                        type="text"
                                        id="nickname"
                                        value={nickname}
                                        onChange={(e) => setNickname(e.target.value)}
                                        placeholder="請輸入您的暱稱"
                                        className="mt-1 block w-full border border-gray-300 rounded-lg shadow-sm p-3 focus:ring-primaryColor-500 focus:border-primaryColor-500"
                                        disabled={isLoading}
                                        required={!isLogin}
                                    />
                                </div>
                            )}

                            <div>
                                <label htmlFor="email" className="block text-sm font-medium text-gray-700">電子郵件</label>
                                <input
                                    type="email"
                                    id="email"
                                    value={email}
                                    onChange={(e) => setEmail(e.target.value)}
                                    placeholder="your.email@example.com"
                                    className="mt-1 block w-full border border-gray-300 rounded-lg shadow-sm p-3 focus:ring-primaryColor-500 focus:border-primaryColor-500"
                                    disabled={isLoading}
                                />
                            </div>
                            <div>
                                <label htmlFor="password" className="block text-sm font-medium text-gray-700">密碼 (至少 6 位)</label>
                                <input
                                    type="password"
                                    id="password"
                                    value={password}
                                    onChange={(e) => setPassword(e.target.value)}
                                    placeholder="******"
                                    className="mt-1 block w-full border border-gray-300 rounded-lg shadow-sm p-3 focus:ring-primaryColor-500 focus:border-primaryColor-500"
                                    disabled={isLoading}
                                    minLength="6"
                                />
                            </div>
                            <button
                                type="submit"
                                disabled={isLoading}
                                className={
                                    "w-full flex items-center justify-center px-4 py-3 rounded-full text-white font-semibold transition duration-300 shadow-lg " +
                                    (isLoading ? "bg-gray-400 cursor-not-allowed" : "bg-primaryColor-600 hover:bg-primaryColor-700")
                                }
                            >
                                {isLoading ? '處理中...' : (isLogin ? '登入' : '註冊')}
                            </button>
                        </form>

                        <div className="mt-6 text-center">
                            <button
                                onClick={() => { setIsLogin(prev => !prev); setToastMessage(null); setNickname(''); }}
                                className="text-primaryColor-600 hover:text-primaryColor-800 font-medium text-sm"
                            >
                                {isLogin ? '還沒有帳號？點此註冊' : '已經有帳號了？點此登入'}
                            </button>
                        </div>
                    </div>
                </div>
            );
        });
        
		/**
         * 支出 Modal (核心邏輯獨立)
         */
        function AgentExpenseBadge({ expense }) {
          if (expense?.source !== 'api' || typeof expense.createdBy !== 'string' || !expense.createdBy.startsWith('agent:')) return null;
          return (
            <span className="inline-block rounded bg-slate-100 px-1.5 py-0.5 text-xs font-medium text-slate-600">
              由 agent 建立 · {expense.createdBy.slice('agent:'.length)}
            </span>
          );
        }

        const ExpenseModal = memo(({ db, auth, currentUserId, members, expenses, luggage, getInitialShares, state, onClose, getDisplayName, isReadOnly, canManageMembers, onManageMembers, onManageLuggage, collectionId, liveExchangeRates, defaultCurrency, currentUserLabel, isOnline, onExpenseSaved, onExpenseSaveFailed, isReceiptScanning, setIsReceiptScanning, setReceiptScanStatus, receiptCancelRef }) => {
            const [newExpense, setNewExpense] = useState({
                description: '',
                originalAmount: '',
                currency: defaultCurrency || DEFAULT_CURRENCY,
                payerName: currentUserId || '',
                shares: {}, 
                imageUrl: '',
                imagePath: '',
                imageName: '',
                imageDataUrl: '',
                category: EXPENSE_CATEGORIES.OTHER,
                luggageId: '',
                taxRefund: { eligible: false, status: 'pending' },
                occurredAt: formatExpenseDateTimeLocal(),
                items: [],
                receiptDiscounts: [],
            });
            const [isMultiPayer, setIsMultiPayer] = useState(false);
            const [customPayers, setCustomPayers] = useState({});
            const [splitMode, setSplitMode] = useState('shares'); // 'shares' | 'items'
            const [itemAssignments, setItemAssignments] = useState({});
            const [categoryWasManuallySelected, setCategoryWasManuallySelected] = useState(false);
            const [imageFile, setImageFile] = useState(null);
            const [imagePreviewUrl, setImagePreviewUrl] = useState('');
            const [removeExistingImage, setRemoveExistingImage] = useState(false);
            const [isLoadingModal, setIsLoadingModal] = useState(false);
            const [modalError, setModalError] = useState(null);
            const [uploadStatus, setUploadStatus] = useState('');
            const [receiptOcrStatus, setReceiptOcrStatus] = useState('');
            const ocrRequestRef = useRef(null);
            useEffect(() => {
                if (!state.isOpen) ocrRequestRef.current?.cancel();
                return () => ocrRequestRef.current?.cancel();
            }, [state.isOpen]);
            const [isReceiptOcrLoading, setIsReceiptOcrLoading] = useState(false);
            // 暫時保留 OCR 金額資料流，讓行動裝置可直接辨別是服務沒回傳、
            // 前端沒接受，或是受控欄位沒有渲染。只顯示金額，不顯示收據文字。
            const [receiptOcrDiagnostic, setReceiptOcrDiagnostic] = useState(null);
            const [duplicateCandidates, setDuplicateCandidates] = useState([]);
            const handledReceiptFileRef = useRef(null);
            const imageInputRef = useRef(null);
            // The OCR response is asynchronous.  Do not reset the form on a
            // harmless parent re-render while it is arriving.
            const initializedModalKeyRef = useRef(null);
            const { isPresent: isExpenseModalPresent, isEntering: isExpenseModalEntering, isExiting: isExpenseModalExiting } = useAnimatedPresence(state.isOpen);

            const isEditing = state.isEditing;
            const expenseToEdit = state.editingExpense;
            const isReceiptOcrEntry = Boolean(state.isReceiptOcr) && !isEditing;
            const isFormDisabled = isReadOnly || isReceiptOcrLoading || Boolean(isReceiptScanning);
            const modalTitle = isEditing ? '編輯支出記錄' : (isReceiptOcrEntry ? '拍照／選取收據' : '新增支出記錄');
            const submitText = isEditing ? '儲存修改' : '確認新增支出';
            
            const { rate: currentExchangeRate, amount: amountInTWD } = resolveExpenseConversion(
                newExpense, isEditing ? expenseToEdit : null,
                liveExchangeRates[newExpense.currency] || DEFAULT_EXCHANGE_RATES[newExpense.currency] || 1.0,
            );

            // ✨ NEW: 選單不列 TWD（因為是預設幣），TWD 改用左邊的 TW 按鈕切換
            const nonTwdCurrencies = CURRENCIES.filter(c => c !== DEFAULT_CURRENCY);
            // 當 currency 是 TWD 時，下拉選單顯示「最後一次選的外幣」作為參考
            const lastForeignCurrency = localStorage.getItem(LAST_EXPENSE_CURRENCY_KEY) || nonTwdCurrencies[0] || 'JPY';


            useEffect(() => {
                if (!state.isOpen) {
                    initializedModalKeyRef.current = null;
                    return;
                }

                const modalKey = isEditing && expenseToEdit ? `edit-${expenseToEdit.id}` : 'new';
                if (initializedModalKeyRef.current === modalKey) return;
                initializedModalKeyRef.current = modalKey;

                if (state.isOpen) {
                    if (isEditing && expenseToEdit) {
                        const initialShares = members.reduce((acc, name) => ({ 
                            ...acc, 
                            [name]: expenseToEdit.shares[name] !== undefined ? expenseToEdit.shares[name] : 0 
                        }), {});
                        // A changed edit key is the external record switch; its fields must synchronously replace this modal's draft.
                        // eslint-disable-next-line react-hooks/set-state-in-effect
                        setNewExpense({
                            description: expenseToEdit.description,
                            originalAmount: expenseToEdit.originalAmount,
                            currency: expenseToEdit.currency || DEFAULT_CURRENCY,
                            payerName: expenseToEdit.payerName,
                            shares: initialShares,
                            imageUrl: expenseToEdit.imageUrl || '',
                            imagePath: expenseToEdit.imagePath || '',
                            imageName: expenseToEdit.imageName || '',
                            imageDataUrl: expenseToEdit.imageDataUrl || '',
                            category: normalizeExpenseCategory(expenseToEdit.category),
                            luggageId: getExpenseLuggageId(expenseToEdit),
                            taxRefund: expenseToEdit.taxRefund || { eligible: false, status: 'pending' },
                            occurredAt: formatExpenseDateTimeLocal(expenseToEdit.timestamp),
                            items: Array.isArray(expenseToEdit.items) ? expenseToEdit.items : [],
                            receiptDiscounts: normalizeReceiptDiscounts(expenseToEdit.receiptDiscounts),
                        });
                        setCategoryWasManuallySelected(true);
                        setImagePreviewUrl(expenseToEdit.imageUrl || expenseToEdit.imageDataUrl || '');
                        if (expenseToEdit.payers && typeof expenseToEdit.payers === 'object' && Object.keys(expenseToEdit.payers).length > 0) {
                            setIsMultiPayer(true);
                            setCustomPayers({ ...expenseToEdit.payers });
                        } else {
                            setIsMultiPayer(false);
                            setCustomPayers({});
                        }
                        if (expenseToEdit.itemAssignments && typeof expenseToEdit.itemAssignments === 'object' && Object.keys(expenseToEdit.itemAssignments).length > 0) {
                            setSplitMode('items');
                            setItemAssignments({ ...expenseToEdit.itemAssignments });
                        } else {
                            setSplitMode('shares');
                            setItemAssignments({});
                        }
					} else {
					  // 決定預設的付款人：
					  // 1. 如果 members 裡包含 currentUserId，優先用 currentUserId
					  // 2. 否則，如果有成員顯示名稱 == currentUserLabel，就用那個成員
					  // 3. 都沒有就 fallback 回原本的邏輯
					  let defaultPayerId = null;

					  if (currentUserId && members.includes(currentUserId)) {
						defaultPayerId = currentUserId;
					  }

					  if (!defaultPayerId && currentUserLabel) {
						for (const memberId of members) {
						  try {
							const label = getDisplayName(memberId);
							if (label === currentUserLabel) {
							  defaultPayerId = memberId;
							  break;
							}
						  } catch (_e) {
							// getDisplayName 出錯就忽略
						  }
						}
					  }

					  if (!defaultPayerId) {
						defaultPayerId = currentUserId || members[0] || '';
					  }

                      // ✨ NEW: 幣別記憶讀取邏輯
                      const savedCurrency = localStorage.getItem(LAST_EXPENSE_CURRENCY_KEY);
                      const initialCurrency = savedCurrency || defaultCurrency || DEFAULT_CURRENCY;

					  setNewExpense({
						description: '',
						originalAmount: '',
						currency: initialCurrency, // ✨ 改用記憶或預設幣別
						payerName: defaultPayerId,
						shares: getInitialShares(),
                        imageUrl: '',
                        imagePath: '',
                        imageName: '',
                        imageDataUrl: '',
                        category: EXPENSE_CATEGORIES.OTHER,
                        luggageId: '',
                        taxRefund: { eligible: false, status: 'pending' },
                        occurredAt: formatExpenseDateTimeLocal(),
                        items: [],
                        receiptDiscounts: [],
					  });
                      setCategoryWasManuallySelected(false);
                      setImagePreviewUrl('');
                      setIsMultiPayer(false);
                      setCustomPayers({});
                      setSplitMode('shares');
                      setItemAssignments({});
					}

                    setImageFile(null);
                    setRemoveExistingImage(false);
                    setModalError(null);
                    setUploadStatus('');
                    setReceiptOcrStatus('');
                    setReceiptOcrDiagnostic(null);
                    setDuplicateCandidates([]);
                    handledReceiptFileRef.current = null;
                }
            }, [state.isOpen, isEditing, expenseToEdit, members, currentUserId, getInitialShares, currentUserLabel, getDisplayName, defaultCurrency]);

            useEffect(() => {
                return () => {
                    if (imagePreviewUrl && imagePreviewUrl.startsWith('blob:')) {
                        URL.revokeObjectURL(imagePreviewUrl);
                    }
                };
            }, [imagePreviewUrl]);

            const handleInputChange = (e) => {
                const { name, value } = e.target;
                const parsedVal = name === 'originalAmount' ? (value === '' ? '' : parseFloat(value) || '') : value;
                setNewExpense(prev => {
                    const nextExpense = {
                        ...prev,
                        [name]: parsedVal,
                    };
                    if (name === 'description' && !isEditing && !categoryWasManuallySelected) {
                        nextExpense.category = inferExpenseCategory(value);
                    }
                    return nextExpense;
                });
                if (name === 'originalAmount' && isMultiPayer) {
                    const total = parseFloat(value) || 0;
                    setCustomPayers(prev => {
                        const otherTotal = Object.entries(prev)
                            .filter(([k]) => k !== newExpense.payerName)
                            .reduce((sum, [, v]) => sum + (Number(v) || 0), 0);
                        return {
                            ...prev,
                            [newExpense.payerName]: Math.max(0, Math.round((total - otherTotal) * 100) / 100),
                        };
                    });
                }
                if (name === 'payerName' && isMultiPayer) {
                    const total = Number(newExpense.originalAmount) || 0;
                    setCustomPayers(prev => {
                        const otherTotal = Object.entries(prev)
                            .filter(([k]) => k !== value)
                            .reduce((sum, [, v]) => sum + (Number(v) || 0), 0);
                        return {
                            ...prev,
                            [value]: Math.max(0, Math.round((total - otherTotal) * 100) / 100),
                        };
                    });
                }
            };

            const toggleMultiPayer = () => {
                setIsMultiPayer(prev => {
                    const next = !prev;
                    if (next) {
                        const amt = Number(newExpense.originalAmount) || 0;
                        setCustomPayers({ [newExpense.payerName]: amt });
                    } else {
                        setCustomPayers({});
                    }
                    return next;
                });
            };

            const handleCustomPayerChange = (memberId, val) => {
                const numVal = val === '' ? '' : Math.max(0, Number(val) || 0);
                setCustomPayers(prev => {
                    const updated = { ...prev, [memberId]: numVal };
                    if (memberId !== newExpense.payerName) {
                        const total = Number(newExpense.originalAmount) || 0;
                        const otherTotal = Object.entries(updated)
                            .filter(([k]) => k !== newExpense.payerName)
                            .reduce((sum, [, v]) => sum + (Number(v) || 0), 0);
                        updated[newExpense.payerName] = Math.max(0, Math.round((total - otherTotal) * 100) / 100);
                    }
                    return updated;
                });
            };


            const currentItemSplits = useMemo(() => {
                if (splitMode !== 'items' || !Array.isArray(newExpense.items) || newExpense.items.length === 0) return null;
                return computeItemSplits(newExpense.items, itemAssignments, newExpense.payerName, members, newExpense.originalAmount);
            }, [splitMode, newExpense.items, itemAssignments, newExpense.payerName, members, newExpense.originalAmount]);

            const toggleItemAssignment = (idx, target) => {
                setItemAssignments(prev => {
                    const current = prev[idx];
                    if (current === target) {
                        const next = { ...prev };
                        delete next[idx];
                        return next;
                    }
                    return { ...prev, [idx]: target };
                });
            };

            const applyItemSplit = (index = null, parts = 2) => {
                const result = splitExpenseItems(
                    newExpense.items || [], itemAssignments, newExpense.currency, index, parts,
                );
                setNewExpense(prev => ({ ...prev, items: result.items }));
                setItemAssignments(result.assignments);
            };

            const splitExpenseItem = (idx, partsCount = 2) => applyItemSplit(idx, partsCount);
            const splitAllMultiQuantityItems = () => applyItemSplit();

            const handleCurrencyChange = (e) => {
                 const selectedCurrency = e.target.value;
                 setNewExpense(prev => ({
                    ...prev,
                    currency: selectedCurrency,
                    taxRefund: prev.taxRefund?.eligible
                      ? { ...createTaxRefund({ currency: selectedCurrency, originalAmount: prev.originalAmount, exchangeRate: liveExchangeRates[selectedCurrency] || DEFAULT_EXCHANGE_RATES[selectedCurrency] || 1 }), status: prev.taxRefund.status }
                      : prev.taxRefund,
                 }));
                 // ✨ NEW: 幣別記憶儲存邏輯
                 localStorage.setItem(LAST_EXPENSE_CURRENCY_KEY, selectedCurrency);
            };

            const taxRefundPreview = newExpense.taxRefund?.eligible
              ? { ...createTaxRefund({
                  currency: newExpense.currency,
                  originalAmount: newExpense.originalAmount,
                  exchangeRate: currentExchangeRate,
                  country: newExpense.taxRefund.country,
                  status: newExpense.taxRefund.status,
                }) }
              : null;

            const compressImage = (file) => new Promise((resolve, reject) => {
                const imageUrl = URL.createObjectURL(file);
                const image = new Image();
                image.onload = () => {
                    const targets = [
                        { maxSide: 2000, quality: 0.85 },
                        { maxSide: 1600, quality: 0.82 },
                        { maxSide: 1200, quality: 0.76 },
                        { maxSide: 1000, quality: 0.72 },
                    ];

                    const renderTarget = (targetIndex) => {
                      try {
                        const { maxSide, quality } = targets[targetIndex];
                        const scale = Math.min(1, maxSide / Math.max(image.width, image.height));
                        const width = Math.max(1, Math.round(image.width * scale));
                        const height = Math.max(1, Math.round(image.height * scale));
                        const canvas = document.createElement('canvas');
                        canvas.width = width;
                        canvas.height = height;
                        const ctx = canvas.getContext('2d');
                        ctx.imageSmoothingEnabled = true;
                        ctx.imageSmoothingQuality = 'high';
                        ctx.drawImage(image, 0, 0, width, height);

                        canvas.toBlob((blob) => {
                            if (!blob) {
                                URL.revokeObjectURL(imageUrl);
                                reject(new Error('圖片壓縮失敗，請換一張圖片。'));
                                return;
                            }
                            const reader = new FileReader();
                            reader.onload = () => {
                                const dataUrl = reader.result;
                                if (typeof dataUrl === 'string' && dataUrl.length <= 850000) {
                                    URL.revokeObjectURL(imageUrl);
                                    resolve({ dataUrl, blob, width, height });
                                    return;
                                }
                                if (targetIndex < targets.length - 1) {
                                    renderTarget(targetIndex + 1);
                                    return;
                                }
                                URL.revokeObjectURL(imageUrl);
                                reject(new Error('圖片壓縮後仍太大，請裁切或換一張圖片。'));
                            };
                            reader.onerror = () => {
                                URL.revokeObjectURL(imageUrl);
                                reject(new Error('圖片轉換失敗，請換一張圖片。'));
                            };
                            reader.readAsDataURL(blob);
                        }, 'image/jpeg', quality);
                      } catch (err) {
                        URL.revokeObjectURL(imageUrl);
                        reject(err);
                      }
                    };
                    renderTarget(0);
                };
                image.onerror = () => {
                    URL.revokeObjectURL(imageUrl);
                    reject(new Error('圖片載入失敗，請確認檔案格式。'));
                };
                image.src = imageUrl;
            });

            const recognizeReceipt = async (file) => {
                if (!auth?.currentUser) {
                    setIsReceiptScanning?.(false);
                    return;
                }
                if (!isOnline) {
                    setReceiptOcrStatus('目前離線，已保留收據圖片；恢復連線後可重新選取圖片辨識。');
                    setIsReceiptScanning?.(false);
                    return;
                }
                ocrRequestRef.current?.cancel();
                const request = createOcrRequest();
                ocrRequestRef.current = request;
                receiptCancelRef.current = request.cancel;
                const reportStage = text => { setReceiptOcrStatus(text); setReceiptScanStatus?.(text); };
                setIsReceiptOcrLoading(true);
                setIsReceiptScanning?.(true);
                reportStage('正在壓縮收據圖片…');
                try {
                    let uploadBlob = file;
                    try {
                        const { blob } = await request.run(() => compressImage(file));
                        if (blob) {
                            uploadBlob = blob;
                        }
                    } catch (_err) {
                        if (request.signal.aborted) throw _err;
                        // fallback to original file
                    }
                    reportStage('正在驗證登入並準備上傳…');
                    const idToken = await request.run(() => auth.currentUser.getIdToken());
                    reportStage('正在上傳及等待 AI 辨識（最多約 2 分鐘，可取消）…');
                    const response = await request.run(() => fetch(RECEIPT_OCR_ENDPOINT, {
                        method: 'POST',
                        headers: {
                          Authorization: `Bearer ${idToken}`,
                          'Content-Type': uploadBlob.type || file.type,
                        },
                        body: uploadBlob,
                        signal: request.signal,
                    }));
                    const payload = await request.run(() => response.json().catch(() => ({})));
                    if (request.signal.aborted || ocrRequestRef.current !== request) return;
                    if (!response.ok) throw new Error(ocrResponseError(response.status, payload));
                    const fields = normalizeReceiptOcrResult(payload);
                    if (!Object.keys(fields).length) throw new Error('沒有辨識到可預填的欄位，請手動輸入。');
                    setReceiptOcrDiagnostic({
                        receivedAmount: payload.originalAmount ?? payload.amount ?? '（服務未回傳）',
                        normalizedAmount: fields.originalAmount === undefined ? '（無法解析）' : String(fields.originalAmount),
                        build: 'ocr-trace-2026-08-12-1408',
                    });
                    setNewExpense((previous) => {
                        const nextExpense = mergeReceiptOcrIntoExpense(previous, payload);
                        return {
                          ...nextExpense,
                          category: !categoryWasManuallySelected
                            ? (fields.category || (fields.description ? inferExpenseCategory(fields.description) : previous.category))
                            : previous.category,
                        };
                    });
                    setReceiptOcrStatus(receiptOcrReviewMessage(payload));
                } catch (error) {
                    if (ocrRequestRef.current !== request) return;
                    setReceiptOcrDiagnostic(null);
                    setReceiptOcrStatus(request.signal.aborted ? request.message() : `收據未能自動辨識：${error.message}`);
                } finally {
                    request.dispose();
                    if (ocrRequestRef.current === request) {
                        ocrRequestRef.current = null;
                        receiptCancelRef.current = null;
                        setIsReceiptOcrLoading(false);
                        setIsReceiptScanning?.(false);
                    }
                }
            };

            const handleImageChange = (e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                if (!file.type.startsWith('image/')) {
                    setModalError('請選擇圖片檔。');
                    return;
                }
                if (file.size > 20 * 1024 * 1024) {
                    setModalError('圖片檔案請小於 20MB。');
                    return;
                }
                if (imagePreviewUrl && imagePreviewUrl.startsWith('blob:')) {
                    URL.revokeObjectURL(imagePreviewUrl);
                }
                setImageFile(file);
                setImagePreviewUrl(URL.createObjectURL(file));
                setRemoveExistingImage(false);
                setModalError(null);
                if (isReceiptOcrEntry) {
                    recognizeReceipt(file);
                }
            };

            // 收據入口先選擇「拍照」或「上傳照片」；選好檔案才開啟此 modal。
            // 用 ref 確保 OCR 預填後的 state 更新不會重複送出同一張照片。
            useEffect(() => {
                const file = state.receiptImageFile;
                if (!isReceiptOcrEntry || !file || handledReceiptFileRef.current === file) return;
                handledReceiptFileRef.current = file;
                if (!file.type.startsWith('image/')) {
                    // The browser supplies this file outside React; reject a non-image before any OCR or preview work starts.
                    // eslint-disable-next-line react-hooks/set-state-in-effect
                    setModalError('請選擇圖片檔。');
                    setIsReceiptScanning?.(false);
                    return;
                }
                if (file.size > 20 * 1024 * 1024) {
                    setModalError('圖片檔案請小於 20MB。');
                    setIsReceiptScanning?.(false);
                    return;
                }
                setImageFile(file);
                setImagePreviewUrl(URL.createObjectURL(file));
                setRemoveExistingImage(false);
                setModalError(null);
                recognizeReceipt(file);
            }, [isReceiptOcrEntry, state.receiptImageFile]);

            const clearSelectedImage = () => {
                if (imagePreviewUrl && imagePreviewUrl.startsWith('blob:')) {
                    URL.revokeObjectURL(imagePreviewUrl);
                }
                // React state alone does not clear Safari's native file control.
                // Reset it as well, otherwise its small selected-image indicator
                // remains after the user has removed the attachment.
                if (imageInputRef.current) imageInputRef.current.value = '';
                setImageFile(null);
                setImagePreviewUrl('');
                setRemoveExistingImage(Boolean(newExpense.imageUrl || newExpense.imageDataUrl));
            };

            const handleShareChange = (name, delta) => {
                setNewExpense(prev => {
                    const currentShares = prev.shares[name] || 0;
                    const newShares = Math.max(0, currentShares + delta);
                    return {
                        ...prev,
                        shares: applyShareOverrides(prev.shares, { [name]: newShares }),
                    };
                });
            };

            const setToPersonalExpense = () => {
                const payer = newExpense.payerName;
                const personalShares = members.reduce((acc, name) => {
                    acc[name] = name === payer ? 1 : 0;
                    return acc;
                }, {});
                setNewExpense(prev => ({
                    ...prev,
                    shares: personalShares,
                }));
            };

            const saveExpense = async (skipDuplicateCheck = false) => {
                if (isReadOnly) {
                    setModalError('您正在瀏覽共享紀錄簿，無法進行修改。請切換回您的私有紀錄簿。');
                    return;
                }
                if (!db || !currentUserId) return;

                if (!isOnline && imageFile) {
                    setModalError('離線時無法上傳收據圖片；請先移除圖片，或恢復連線後再儲存。');
                    return;
                }

                try {
                    validateExpenseRecord(newExpense, members, { legacyForm: true });
                } catch (error) {
                    setModalError(error.message);
                    return;
                }
                const occurredAt = parseExpenseDateTimeLocal(newExpense.occurredAt);
                if (!occurredAt) {
                    setModalError('請設定有效的建立日期與時間。');
                    return;
                }

                if (!skipDuplicateCheck) {
                    const matches = findDuplicateExpenses({
                        expense: {
                            ...newExpense,
                            id: isEditing ? expenseToEdit?.id : undefined,
                            timestamp: occurredAt,
                        },
                        expenses,
                        excludeExpenseId: isEditing ? expenseToEdit?.id : undefined,
                        payerIdentityOptions: { members, getDisplayName },
                    });
                    if (matches.length > 0) {
                        setDuplicateCandidates(matches);
                        return;
                    }
                }

                setIsLoadingModal(true);
                setModalError(null);
                let uploadedImagePath = '';
                try {
                    const collectionPath = getGroupExpensesPath(collectionId);
                    const docRef = isEditing
                        ? doc(db, `${collectionPath}/${expenseToEdit.id}`)
                        : doc(collection(db, collectionPath));

                    let imageFields = {
                        imageUrl: newExpense.imageUrl || '',
                        imagePath: newExpense.imagePath || '',
                        imageName: newExpense.imageName || '',
                        imageDataUrl: newExpense.imageDataUrl || '',
                    };

                    const validPayers = isMultiPayer && newExpense.payerName !== SELF_PAYER_KEY
                        ? validatePayers(customPayers, members, newExpense.originalAmount) : null;

                    if (removeExistingImage) {
                        imageFields = { imageUrl: '', imagePath: '', imageName: '', imageDataUrl: '' };
                    }
                    if (imageFile) {
                        setUploadStatus('正在壓縮圖片...');
                        const { blob } = await compressImage(imageFile);
                        setUploadStatus('正在上傳圖片到 Firebase Storage...');
                        const imagePath = createExpenseImagePath(collectionId, docRef.id, crypto.randomUUID());
                        const { getStorage, storageRef, uploadBytes, getDownloadURL } = await _getStorage();
                        const sRef = storageRef(getStorage(getFirebaseApp()), imagePath);
                        uploadedImagePath = imagePath;
                        const uploadResult = await uploadBytes(sRef, blob, { contentType: 'image/jpeg' });
                        const imageUrl = await getDownloadURL(uploadResult.ref);
                        imageFields = { imageUrl, imagePath, imageName: imageFile.name, imageDataUrl: '' };
                        setUploadStatus('');
                    }

                    let customSplitsToSave = null;
                    let itemAssignmentsToSave = null;

                    if (splitMode === 'items' && currentItemSplits) {
                        customSplitsToSave = currentItemSplits;
                        itemAssignmentsToSave = itemAssignments;
                    }

                    const record = buildExpenseRecord({
                        ...newExpense,
                        occurredAt,
                        exchangeRate: currentExchangeRate,
                        taxRefund: taxRefundPreview,
                        payers: validPayers,
                        customSplits: customSplitsToSave,
                        itemAssignments: itemAssignmentsToSave,
                    }, { saved: isEditing ? expenseToEdit : null });

                    const expenseToSave = {
                        ...record,
                        ...(!record.payers && isEditing && expenseToEdit?.payers ? { payers: deleteField() } : {}),
                        ...(!record.customSplits && isEditing && expenseToEdit?.customSplits
                            ? { customSplits: deleteField(), itemAssignments: deleteField() } : {}),
                        ...(!record.receiptDiscounts && isEditing && expenseToEdit?.receiptDiscounts
                            ? { receiptDiscounts: deleteField() } : {}),
                        ...(isEditing ? {} : { creatorId: currentUserId }),
                        appId: appId,
                        ...imageFields,
                    };

                    const writePromise = isEditing
                      ? updateDoc(docRef, expenseToSave)
                      : setDoc(docRef, expenseToSave);

                    // A Firestore write is queued locally before this Promise resolves. The
                    // Promise itself waits for a server acknowledgement, which can hang when
                    // Safari reports an interface as online but the network is unreachable.
                    // Close on the local enqueue; report a later rejected write globally.
                    finalizeExpenseImageWrite({
                      write: writePromise,
                      oldPath: isGroupImagePath(newExpense.imagePath, appId, collectionId) ? newExpense.imagePath : '',
                      newPath: imageFields.imagePath,
                      remove: removeReceiptImage,
                      onCleanupError: error => console.warn('收據圖片清理失敗，支出資料未受影響：', error),
                    }).catch((writeError) => {
                      console.error('支出同步失敗：', writeError);
                      onExpenseSaveFailed?.(writeError);
                    });
                    uploadedImagePath = ''; // Cleanup ownership passed to the acknowledgement handler.
                    onExpenseSaved?.({ queued: !isOnline, isEditing });
                    onClose();
                } catch (e) {
                    if (uploadedImagePath) {
                        try { await removeReceiptImage(uploadedImagePath); }
                        catch (cleanupError) { console.warn('清理未儲存的新圖片失敗：', cleanupError); }
                    }
                    console.error("Error saving document: ", e);
                    setModalError(`儲存支出失敗: ${e.message}`);
                    setUploadStatus('');
                } finally {
                    setIsLoadingModal(false);
                }
            };
            
            if (!isExpenseModalPresent) return null;

            return (
              // 應用 force-gpu 到背景層
              <div 
                key={isEditing && expenseToEdit ? expenseToEdit.id : 'add-new'} 
                className={`app-modal-backdrop items-start overflow-y-auto ${isExpenseModalEntering ? 'app-modal-backdrop--enter' : ''} ${isExpenseModalExiting ? 'app-modal-backdrop--exit' : ''}`}
                onMouseDown={(event) => { if (event.target === event.currentTarget && !isReceiptOcrLoading && !isReceiptScanning) onClose(); }}
              >
                {/* 修正：新增 h-full 和 flex flex-col 讓內容可以獨立滾動 */}
                <div role="dialog" aria-modal="true" aria-label={modalTitle} className={`app-modal-surface bg-white rounded-xl w-full max-w-lg shadow-2xl my-4 h-full sm:h-auto sm:max-h-[95vh] flex flex-col force-gpu ${isExpenseModalEntering ? 'app-modal-surface--enter' : ''} ${isExpenseModalExiting ? 'app-modal-surface--exit' : ''}`}>
                  
                  {/* 頂部：固定標題 (flex-shrink-0) */}
                  <div className="p-6 border-b flex justify-between items-center flex-shrink-0">
                    <h3 className="text-xl font-bold text-gray-800">
                        {modalTitle} {isReadOnly && <span className="text-red-500 ml-2">(唯讀)</span>}
                    </h3>
                    <button onClick={onClose} disabled={isReceiptOcrLoading || Boolean(isReceiptScanning)} className="p-2 rounded-full hover:bg-gray-100 text-gray-600 transition hover:scale-110 transform disabled:opacity-30 disabled:hover:scale-100" aria-label="關閉視窗">
                      <X className="w-6 h-6" />
                    </button>
                  </div>

                  {/* 中間內容：可滾動 (flex-1 overflow-y-auto) */}
                  <div className="p-6 space-y-5 flex-1 overflow-y-auto">
                    {isEditing && <AgentExpenseBadge expense={expenseToEdit} />}
                    {modalError && <p className="text-red-600 bg-red-100 p-3 rounded-lg text-sm">{modalError}</p>}
                    {uploadStatus && <p className="text-primaryColor-700 bg-primaryColor-50 p-3 rounded-lg text-sm">{uploadStatus}</p>}
                    
                    {/* 1. 品項與金額 */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div>
                        <label htmlFor="description" className="block text-sm font-medium text-gray-700">品項/描述</label>
                        <input
                          key="expense-description" 
                          type="text"
                          id="description"
                          name="description"
                          value={newExpense.description}
                          onChange={handleInputChange}
                          placeholder="例如: 晚餐，電影票"
                          className="mt-1 block w-full border border-gray-300 rounded-lg shadow-sm p-3 focus:ring-primaryColor-500 focus:border-primaryColor-500 disabled:bg-gray-100 disabled:cursor-not-allowed bg-white text-gray-900 caret-primaryColor-600"
                          disabled={isFormDisabled}
                        />
                      </div>
                      
                      {/* 幣別選擇與金額輸入 */}
                      <div>
                        <label htmlFor="originalAmount" className="block text-sm font-medium text-gray-700">幣值/金額</label>
                        <div className="flex space-x-2 mt-1">
                          {/* ✨ NEW: TW toggle button - 在幣值下拉左邊，按下去這筆變 TWD，再按一次切回最後選的外幣 */}
                          <button
                            type="button"
                            onClick={() => {
                              setNewExpense(prev => ({
                                ...prev,
                                currency: prev.currency === DEFAULT_CURRENCY ? lastForeignCurrency : DEFAULT_CURRENCY
                              }));
                              // 注意：兩種情況都不寫 localStorage — 切換 TWD 跟切回外幣都不影響下次預設
                            }}
                            className={`flex-shrink-0 px-3 py-2 rounded-lg border text-sm font-semibold transition ${
                              newExpense.currency === DEFAULT_CURRENCY
                                ? 'bg-primaryColor-600 text-white border-primaryColor-600 shadow-sm'
                                : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                            } disabled:opacity-50 disabled:cursor-not-allowed`}
                            disabled={isFormDisabled}
                            title="點擊切換 TWD ↔ 最後選的幣值（不影響下次預設）"
                          >
                            TW
                          </button>
                          <select
                              id="currency"
                              name="currency"
                              value={newExpense.currency === DEFAULT_CURRENCY ? lastForeignCurrency : newExpense.currency}
                              onChange={handleCurrencyChange}
                              className="block flex-shrink-0 w-auto border border-gray-300 rounded-lg shadow-sm p-3 focus:ring-primaryColor-500 focus:border-primaryColor-500 bg-white disabled:bg-gray-100 disabled:cursor-not-allowed"
                              disabled={isFormDisabled}
                          >
                            {nonTwdCurrencies.map(code => (
                                <option key={code} value={code}>{code}</option>
                            ))}
                          </select>
                          <input
                            key="expense-amount"
                            type="number"
                            id="originalAmount"
                            name="originalAmount"
                            value={newExpense.originalAmount}
                            onChange={handleInputChange}
                            placeholder="100.00"
                            className="block w-full border border-gray-300 rounded-lg shadow-sm p-3 focus:ring-primaryColor-500 focus:border-primaryColor-500 disabled:bg-gray-100 disabled:cursor-not-allowed bg-white text-gray-900 caret-primaryColor-600"
                            disabled={isFormDisabled}
                          />
                        </div>
                        
                        {/* 顯示換算後的台幣金額 */}
                        {newExpense.originalAmount > 0 && newExpense.currency !== DEFAULT_CURRENCY && (
                           <p className="mt-1 text-xs text-gray-500 italic">
                               換算台幣 (TWD) 約: 
                               <span className="font-semibold text-primaryColor-600 ml-1">TWD {amountInTWD.toFixed(2)}</span>
                               (匯率: {currentExchangeRate})
                           </p>
                        )}
                        {newExpense.originalAmount > 0 && newExpense.currency === DEFAULT_CURRENCY && (
                           <p className="mt-1 text-xs text-gray-500 italic">
                               分帳計算使用此金額 (TWD)
                           </p>
                        )}
                      </div>
                    </div>

                    <ReceiptDiscountDetails breakdown={receiptDiscountBreakdown(newExpense)} currency={newExpense.currency} />

                    <div>
                      <label htmlFor="expense-occurred-at" className="block text-sm font-medium text-gray-700">建立日期與時間</label>
                      <input
                        id="expense-occurred-at"
                        name="occurredAt"
                        type="datetime-local"
                        value={newExpense.occurredAt}
                        onChange={handleInputChange}
                        className="mt-1 block w-full max-w-64 rounded-lg border border-gray-300 p-3 shadow-sm focus:border-primaryColor-500 focus:ring-primaryColor-500 sm:max-w-none bg-white text-gray-900 caret-primaryColor-600"
                        disabled={isReadOnly}
                      />
                    </div>

                    <div>
                      <label htmlFor="expense-category" className="block text-sm font-medium text-gray-700">支出分類</label>
                      <select
                        id="expense-category"
                        name="category"
                        value={newExpense.category}
                        onChange={(e) => {
                          setCategoryWasManuallySelected(true);
                          setNewExpense(prev => ({ ...prev, category: normalizeExpenseCategory(e.target.value) }));
                        }}
                        className="mt-1 block w-full border border-gray-300 rounded-lg shadow-sm p-3 focus:ring-primaryColor-500 focus:border-primaryColor-500 bg-white"
                        disabled={isReadOnly}
                      >
                        {EXPENSE_CATEGORY_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                      </select>
                      {!isEditing && !categoryWasManuallySelected && <p className="mt-1 text-xs text-gray-500">會依品項自動帶入，可手動調整。</p>}
                    </div>

                    <div>
                      <div className="flex items-center justify-between gap-3">
                        <label htmlFor="expense-luggage" className="block text-sm font-medium text-gray-700">放入行李箱</label>
                        <button
                          type="button"
                          onClick={onManageLuggage}
                          disabled={isReadOnly}
                          className="text-sm font-medium text-primaryColor-600 hover:text-primaryColor-800 disabled:cursor-not-allowed disabled:text-gray-400"
                        >
                          管理行李箱
                        </button>
                      </div>
                      <select
                        id="expense-luggage"
                        value={newExpense.luggageId || ''}
                        onChange={(e) => setNewExpense((prev) => ({ ...prev, luggageId: e.target.value }))}
                        className="mt-1 block w-full border border-gray-300 rounded-lg bg-white p-3 text-sm"
                        disabled={isReadOnly}
                      >
                        <option value="">未指定</option>
                        {normalizeLuggageList(luggage).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                      </select>
                    </div>

                    <div className="pt-4 border-t border-gray-100">
                      <label className="flex items-center gap-3 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={Boolean(newExpense.taxRefund?.eligible)}
                          onChange={(e) => setNewExpense((prev) => ({
                            ...prev,
                            taxRefund: e.target.checked
                              ? createTaxRefund({ currency: prev.currency, originalAmount: prev.originalAmount, exchangeRate: currentExchangeRate })
                              : { eligible: false, status: 'pending' },
                          }))}
                          className="h-4 w-4 rounded border-gray-300 text-primaryColor-600 focus:ring-primaryColor-500"
                          disabled={isReadOnly}
                        />
                        <span className="font-medium text-gray-700">此筆可退稅</span>
                      </label>
                      {taxRefundPreview && (
                        <div className="mt-3 space-y-3 rounded-lg bg-primaryColor-50 p-3">
                          <div>
                            <label htmlFor="tax-refund-country" className="block text-sm font-medium text-gray-700">退稅國家／地區</label>
                            <select
                              id="tax-refund-country"
                              value={newExpense.taxRefund.country || ''}
                              onChange={(e) => {
                                const profile = getTaxRefundProfileByCountry(e.target.value);
                                setNewExpense((prev) => ({
                                  ...prev,
                                  taxRefund: createTaxRefund({ currency: prev.currency, originalAmount: prev.originalAmount, exchangeRate: currentExchangeRate, country: profile?.country, status: prev.taxRefund.status }),
                                }));
                              }}
                              className="mt-1 block w-full border border-gray-300 rounded-lg bg-white p-2 text-sm"
                              disabled={isReadOnly}
                            >
                              <option value="">請選擇國家／地區</option>
                              {TAX_REFUND_PROFILES.map((profile) => <option key={profile.country} value={profile.country}>{profile.label}（{Math.round(profile.rate * 100)}%）</option>)}
                            </select>
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div>
                              <p className="text-sm font-medium text-gray-700">預估退稅金額</p>
                              <p className="mt-1 rounded-lg bg-white p-2 font-semibold text-primaryColor-700">{newExpense.currency} {taxRefundPreview.estimatedAmount.toLocaleString()}</p>
                            </div>
                            <div>
                              <label htmlFor="tax-refund-status" className="block text-sm font-medium text-gray-700">退稅狀態</label>
                              <select
                                id="tax-refund-status"
                                value={newExpense.taxRefund.status || 'pending'}
                                onChange={(e) => setNewExpense((prev) => ({ ...prev, taxRefund: { ...prev.taxRefund, status: e.target.value } }))}
                                className="mt-1 block w-full border border-gray-300 rounded-lg bg-white p-2 text-sm"
                                disabled={isReadOnly}
                              >
                                <option value="pending">待收退稅</option>
                                <option value="received">已收到</option>
                              </select>
                            </div>
                          </div>
                          <p className="text-xs text-gray-500">退款歸付款人，不影響分帳或結算。</p>
                        </div>
                      )}
                    </div>

                    {/* 收據辨識從主畫面獨立入口進入；一般新增支出只上傳附件圖片。 */}
                    <div className="pt-4 border-t border-gray-100">
                      <label htmlFor="expenseImage" className="block text-sm font-medium text-gray-700">
                        {isReceiptOcrEntry ? '拍照／選取收據' : '上傳照片'}
                      </label>
                      <div className="mt-2 flex flex-col sm:flex-row gap-3 sm:items-center">
                        <input
                          ref={imageInputRef}
                          type="file"
                          id="expenseImage"
                          name="expenseImage"
                          accept="image/*"
                          onChange={handleImageChange}
                          className="block w-full text-sm text-gray-600 file:mr-4 file:rounded-full file:border-0 file:bg-primaryColor-50 file:px-4 file:py-2 file:text-sm file:font-semibold file:text-primaryColor-700 hover:file:bg-primaryColor-100 disabled:opacity-50"
                          disabled={isReadOnly}
                        />
                        {imagePreviewUrl && (
                          <button
                            type="button"
                            onClick={clearSelectedImage}
                            className="px-3 py-2 text-sm rounded-lg text-red-600 bg-red-50 hover:bg-red-100 border border-red-100 disabled:opacity-50"
                            disabled={isReadOnly}
                          >
                            移除圖片
                          </button>
                        )}
                      </div>
                      <p className="mt-1 text-xs text-gray-500">
                        {isReceiptOcrEntry
                          ? '可拍照或選取收據圖片（上限 20MB）；辨識結果會預填欄位，確認後才會儲存。'
                          : '支援圖片檔，原圖上限 20MB；儲存前會自動壓縮。'}
                      </p>
                      {isReceiptOcrEntry && (
                        <p className="mt-1 text-xs text-primaryColor-700" role="status" aria-live="polite">
                          {receiptOcrStatus || '選取收據後會自動辨識並預填品項、金額、日期與幣別；不會自動儲存。'}
                        </p>
                      )}
                      {isReceiptOcrEntry && receiptOcrDiagnostic && (
                        <p className="mt-2 rounded-md bg-amber-50 p-2 text-xs text-amber-900" data-testid="receipt-ocr-amount-diagnostic">
                          OCR 金額診斷（暫時）｜服務回傳：{receiptOcrDiagnostic.receivedAmount}；解析後：{receiptOcrDiagnostic.normalizedAmount}；金額欄目前：{newExpense.originalAmount || '（空白）'}；版本：{receiptOcrDiagnostic.build}
                        </p>
                      )}
                      {imagePreviewUrl && (
                        <div className="mt-3">
                          <img
                            src={imagePreviewUrl}
                            alt="支出圖片預覽"
                            width="128"
                            height="128"
                            loading="lazy"
                            className="h-32 w-32 rounded-lg object-cover border border-gray-200 shadow-sm"
                          />
                        </div>
                      )}
                      {Array.isArray(newExpense.items) && newExpense.items.length > 0 && (
                        <div className="mt-3 rounded-xl border border-gray-200 bg-gray-50 p-3">
                          <div className="flex items-center justify-between mb-2">
                            <span className="text-xs font-bold text-gray-700">🧾 已辨識明細（{newExpense.items.length} 項）</span>
                            {newExpense.items.some(it => (it.quantity || 1) > 1) ? (
                              <button
                                type="button"
                                onClick={splitAllMultiQuantityItems}
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold text-purple-700 bg-white hover:bg-purple-100 border border-purple-200 shadow-2xs transition cursor-pointer"
                                title="將所有數量大於 1 的商品一鍵拆分成單件品項"
                              >
                                ✂️ 全部依數量拆開
                              </button>
                            ) : (
                              <span className="text-[11px] text-gray-500">請核對品名與金額</span>
                            )}
                          </div>
                          <div className="max-h-36 overflow-y-auto space-y-1.5 pr-1">
                            {newExpense.items.map((item, idx) => (
                              <div key={idx} className="flex items-center justify-between rounded-lg bg-white p-2 border border-gray-100 text-xs shadow-xs">
                                <div className="min-w-0 flex-grow pr-2">
                                  <div className="flex items-center flex-wrap gap-1">
                                    <span className="font-semibold text-gray-800">{item.name}</span>
                                    {item.originalName && item.originalName !== item.name && (
                                      <span className="text-gray-400">({item.originalName})</span>
                                    )}
                                    {(item.quantity || 1) > 1 && (
                                      <>
                                        <span className="text-primaryColor-600 font-bold">x{item.quantity}</span>
                                        <button
                                          type="button"
                                          onClick={() => splitExpenseItem(idx, item.quantity)}
                                          className="ml-1 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-semibold text-purple-700 bg-purple-50 hover:bg-purple-100 border border-purple-200 transition cursor-pointer"
                                          title={`將此商品依數量拆分成 ${item.quantity} 筆獨立品項`}
                                        >
                                          ✂️ 拆成 {item.quantity} 項
                                        </button>
                                      </>
                                    )}
                                  </div>
                                  <ItemDiscountDetails item={item} currency={newExpense.currency} />
                                </div>
                                <span className="font-bold text-gray-700 flex-shrink-0">
                                  {item.discounts?.length ? '實付 ' : ''} {newExpense.currency} {Number(item.amount).toLocaleString('zh-TW')}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>

                    {/* 2. 付款人 */}
                    <div>
                      <div className="flex justify-between items-center mb-1">
                        <label htmlFor="payerName" className="block text-sm font-medium text-gray-700">付款人</label>
                        {newExpense.payerName !== SELF_PAYER_KEY && members.length > 1 && (
                          <button
                            type="button"
                            onClick={toggleMultiPayer}
                            className="text-xs font-semibold text-primaryColor-600 hover:text-primaryColor-800 transition"
                          >
                            {isMultiPayer ? '✕ 取消共同付款' : '＋ 共同付款'}
                          </button>
                        )}
                      </div>
                      <select
                        id="payerName"
                        name="payerName"
                        value={newExpense.payerName}
                        onChange={handleInputChange}
                        className="mt-1 block w-full border border-gray-300 rounded-lg shadow-sm p-3 focus:ring-primaryColor-500 focus:border-primaryColor-500 bg-white"
                        disabled={isReadOnly}
                      >
                        {members.map(member => (
                          <option key={member} value={member}>
                            {getDisplayName(member)}
                          </option>
                        ))}
                        <option value={SELF_PAYER_KEY}>各自付款</option>
                      </select>

                      {isMultiPayer && newExpense.payerName !== SELF_PAYER_KEY && (
                        <div className="mt-3 p-3 bg-primaryColor-50/50 border border-primaryColor-200 rounded-xl space-y-2.5">
                          <div className="flex justify-between items-center text-xs">
                            <span className="font-semibold text-gray-700">各成員實際出資 ({newExpense.currency})：</span>
                            {(() => {
                              const total = Number(newExpense.originalAmount) || 0;
                              const currentSum = members.reduce((s, m) => s + (Number(customPayers[m]) || 0), 0);
                              const diff = Math.round((currentSum - total) * 100) / 100;
                              if (diff === 0 && total > 0) {
                                return <span className="text-green-600 font-bold">✓ 金額吻合 ({newExpense.currency} {total.toLocaleString()})</span>;
                              }
                              return (
                                <span className={diff > 0 ? "text-red-600 font-bold" : "text-amber-600 font-bold"}>
                                  {diff > 0 ? `超出 ${diff.toLocaleString()}` : `尚差 ${Math.abs(diff).toLocaleString()}`}
                                </span>
                              );
                            })()}
                          </div>
                          <div className="space-y-2">
                            {members.map(member => {
                              const isMainPayer = member === newExpense.payerName;
                              return (
                                <div key={member} className="flex items-center justify-between gap-2 bg-white p-2 rounded-lg border border-gray-200 shadow-2xs">
                                  <span className="text-sm font-medium text-gray-800 truncate flex items-center gap-1">
                                    {getDisplayName(member)}
                                    {isMainPayer && (
                                      <span className="text-[10px] bg-primaryColor-100 text-primaryColor-700 font-bold px-1.5 py-0.5 rounded">
                                        主付
                                      </span>
                                    )}
                                  </span>
                                  <div className="flex items-center gap-1.5">
                                    <span className="text-xs text-gray-400">{newExpense.currency}</span>
                                    <input
                                      type="number"
                                      min="0"
                                      step="any"
                                      value={customPayers[member] ?? ''}
                                      onChange={(e) => handleCustomPayerChange(member, e.target.value)}
                                      placeholder="0"
                                      className="w-28 border border-gray-300 rounded-md p-1 text-right font-mono text-sm focus:ring-1 focus:ring-primaryColor-500 focus:border-primaryColor-500"
                                      disabled={isReadOnly}
                                    />
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                          <p className="text-[11px] text-gray-500">
                            💡 提示：輸入共同付款成員出資的金額，其餘金額會自動分配給主付款人。
                          </p>
                        </div>
                      )}
                    </div>

                    {/* 3. 分帳份數設定 */}
                    <div className="pt-4 border-t border-gray-100">
                      <div className="flex flex-wrap justify-between items-center gap-2 mb-3">
                        <label className="text-lg font-bold text-gray-700">
                          {splitMode === 'items' ? '依品項分配分帳' : '分帳份數'}
                        </label>
                        <div className="flex items-center gap-2">
                          {Array.isArray(newExpense.items) && newExpense.items.length > 0 && (
                            <button
                              type="button"
                              onClick={() => setSplitMode(m => (m === 'items' ? 'shares' : 'items'))}
                              className="text-xs font-semibold px-2.5 py-1 rounded-lg border border-purple-300 text-purple-700 bg-purple-50 hover:bg-purple-100 transition shadow-2xs cursor-pointer"
                            >
                              {splitMode === 'items' ? '切回份數分帳' : '📦 依收據品項分配'}
                            </button>
                          )}
                          {splitMode !== 'items' && (
                            <>
                              <button
                                onClick={onManageMembers}
                                type="button"
                                className="text-sm text-primaryColor-600 hover:text-primaryColor-800 font-medium disabled:text-gray-400 disabled:cursor-not-allowed"
                                disabled={!canManageMembers}
                                title={canManageMembers ? '管理分帳成員與預設份數' : '只有記帳簿擁有者可以操作'}
                              >
                                [管理分帳成員]
                              </button>
                              <button
                                onClick={setToPersonalExpense}
                                type="button"
                                className="text-sm text-primaryColor-600 hover:text-primaryColor-800 font-medium disabled:opacity-50"
                                disabled={isReadOnly}
                              >
                                [設為個人記帳]
                              </button>
                            </>
                          )}
                        </div>
                      </div>

                      {splitMode === 'items' ? (
                        <div className="space-y-3">
                          <ReceiptDiscountDetails breakdown={receiptDiscountBreakdown(newExpense)} currency={newExpense.currency} />
                          <div className="bg-purple-50/70 border border-purple-200 rounded-xl p-3 space-y-2">
                            <div className="flex items-center justify-between flex-wrap gap-2 pb-1">
                              <p className="text-xs font-semibold text-purple-950 leading-relaxed">
                                點選各品項歸屬成員（未標記者自動全歸主付款人）：
                              </p>
                              {newExpense.items.some(it => (it.quantity || 1) > 1) && (
                                <button
                                  type="button"
                                  onClick={splitAllMultiQuantityItems}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold text-purple-800 bg-white hover:bg-purple-100 border border-purple-300 shadow-2xs transition cursor-pointer"
                                  title="將所有數量大於 1 的商品一鍵拆分成單件品項"
                                >
                                  ✂️ 全部依數量拆開
                                </button>
                              )}
                            </div>
                            <div className="max-h-64 overflow-y-auto space-y-2 pr-1">
                              {newExpense.items.map((item, idx) => {
                                const currentAssign = itemAssignments[idx]; // undefined | 'all' | memberId
                                return (
                                  <div key={idx} className="bg-white p-2.5 rounded-lg border border-gray-200 shadow-2xs space-y-2">
                                    <div className="flex justify-between items-start text-xs">
                                      <div className="min-w-0 flex-1 pr-2">
                                        <div className="flex items-center flex-wrap gap-1">
                                          <span className="font-semibold text-gray-800">{item.name}</span>
                                          {item.originalName && item.originalName !== item.name && (
                                            <span className="text-gray-400">({item.originalName})</span>
                                          )}
                                          {(item.quantity || 1) > 1 ? (
                                            <>
                                              <span className="text-primaryColor-600 font-bold">x{item.quantity}</span>
                                              <button
                                                type="button"
                                                onClick={() => splitExpenseItem(idx, item.quantity)}
                                                className="ml-1 inline-flex items-center gap-0.5 px-2 py-0.5 rounded text-[11px] font-semibold text-purple-700 bg-purple-100 hover:bg-purple-200 border border-purple-300 transition cursor-pointer shadow-2xs"
                                                title={`將此商品依數量拆分成 ${item.quantity} 筆獨立品項以分給不同人`}
                                              >
                                                ✂️ 拆成 {item.quantity} 項分給不同人
                                              </button>
                                            </>
                                          ) : (
                                            <button
                                              type="button"
                                              onClick={() => splitExpenseItem(idx, 2)}
                                              className="ml-1 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] text-gray-500 hover:text-purple-700 bg-gray-50 hover:bg-purple-50 border border-gray-200 transition cursor-pointer"
                                              title="將此品項金額均分拆成 2 筆"
                                            >
                                              ✂️ 均分拆 2
                                            </button>
                                          )}
                                        </div>
                                        <ItemDiscountDetails item={item} currency={newExpense.currency} />
                                      </div>
                                      <span className="font-bold text-gray-800 flex-shrink-0 font-mono">
                                        {item.discounts?.length ? '實付 ' : ''} {newExpense.currency} {Number(item.amount).toLocaleString('zh-TW')}
                                      </span>
                                    </div>
                                    <div className="flex items-center flex-wrap gap-1.5 pt-1.5 border-t border-gray-100">
                                      <button
                                        type="button"
                                        onClick={() => toggleItemAssignment(idx, 'all')}
                                        className={`px-2 py-1 text-xs rounded-md border font-medium transition cursor-pointer ${
                                          currentAssign === 'all'
                                            ? 'bg-purple-600 text-white border-purple-600 shadow-xs'
                                            : 'bg-gray-50 text-gray-600 border-gray-200 hover:bg-gray-100'
                                        }`}
                                      >
                                        平分
                                      </button>
                                      {members.map(m => {
                                        const isAssigned = currentAssign === m;
                                        const isPayerDefault = !currentAssign && m === newExpense.payerName;
                                        return (
                                          <button
                                            key={m}
                                            type="button"
                                            onClick={() => toggleItemAssignment(idx, m)}
                                            className={`px-2 py-1 text-xs rounded-md border font-medium transition cursor-pointer ${
                                              isAssigned
                                                ? 'bg-primaryColor-600 text-white border-primaryColor-600 shadow-xs'
                                                : isPayerDefault
                                                ? 'bg-primaryColor-50 text-primaryColor-700 border-primaryColor-300 font-semibold'
                                                : 'bg-gray-50 text-gray-600 border-gray-200 hover:bg-gray-100'
                                            }`}
                                            title={isPayerDefault ? '未指定，自動歸主付款人' : undefined}
                                          >
                                            {getDisplayName(m)} {isPayerDefault && '(預設)'}
                                          </button>
                                        );
                                      })}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </div>

                          {/* 即時分配小計 */}
                          {currentItemSplits && (
                            <div className="bg-gray-50 border border-gray-200 rounded-xl p-3 space-y-2 text-xs">
                              <div className="flex justify-between items-center font-bold text-gray-700 border-b border-gray-200 pb-1.5">
                                <span>分攤金額小計</span>
                                <span className="text-green-600">✓ 合計 {newExpense.currency} {Number(newExpense.originalAmount).toLocaleString('zh-TW')}</span>
                              </div>
                              <div className="grid grid-cols-2 gap-2 pt-0.5">
                                {members.map(m => (
                                  <div key={m} className="flex justify-between items-center bg-white p-2 rounded-lg border border-gray-200 shadow-2xs">
                                    <span className="text-gray-700 font-medium truncate mr-1">{getDisplayName(m)}</span>
                                    <span className="font-bold text-primaryColor-700 font-mono">
                                      {newExpense.currency} {Math.round(currentItemSplits[m] || 0).toLocaleString('zh-TW')}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="space-y-3 pr-2">
                        {members.map(member => {
                          const currentShares = newExpense.shares[member] || 0;
                          const displayMember = getDisplayName(member);
                          const isPayer = newExpense.payerName === member;

                          return (
                            <div key={member} className="flex justify-between items-center bg-gray-50 p-3 rounded-lg border border-gray-200">
                              <span className={`font-medium ${isPayer ? 'text-primaryColor-700' : 'text-gray-700'}`}>
                                {displayMember} {isPayer && '(付款人)'}
                              </span>
                              <div className="flex items-center space-x-2 flex-shrink-0">
                                <button
                                  onClick={() => handleShareChange(member, -1)}
                                  type="button"
                                  className="p-1.5 bg-red-50 text-red-600 rounded-lg transition hover:scale-105 transform hover:bg-red-100 shadow-sm border border-red-200 disabled:opacity-50 disabled:hover:scale-100"
                                  aria-label="減少份數"
                                  disabled={isReadOnly}
                                >
                                  <Minus className="w-5 h-5" />
                                </button>
                                <span className="w-8 text-center font-bold text-lg text-gray-800">{currentShares}</span>
                                <button
                                  onClick={() => handleShareChange(member, 1)}
                                  type="button"
                                  className="p-1.5 bg-green-50 text-green-600 rounded-lg transition hover:scale-105 transform hover:bg-green-100 shadow-sm border border-green-200 disabled:opacity-50 disabled:hover:scale-100"
                                  aria-label="增加份數"
                                  disabled={isReadOnly}
                                >
                                  <Plus className="w-5 h-5" />
                                </button>
                                <span className="text-sm text-gray-500 w-8 text-right">份</span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                      )}
                    </div>
				  </div>

				  {/* 底部：固定儲存按鈕 (flex-shrink-0) */}
				  <div className="p-6 border-t flex justify-end flex-shrink-0">
					  <button
						onClick={saveExpense}
						disabled={isReadOnly || isLoadingModal || isReceiptOcrLoading || Boolean(isReceiptScanning) || !newExpense.description.trim() || newExpense.originalAmount <= 0 || !newExpense.payerName}
						className={
						  "flex items-center px-6 py-3 rounded-full text-white font-semibold transition duration-150 shadow-md " +
						  ((isReadOnly || isLoadingModal || isReceiptOcrLoading || Boolean(isReceiptScanning) || !newExpense.description.trim() || newExpense.originalAmount <= 0 || !newExpense.payerName)
							? "bg-gray-400 cursor-not-allowed"
							: "bg-primaryColor-600 hover:bg-primaryColor-700 hover:shadow-lg")
						}
					  >
						{isLoadingModal ? '儲存中...' : (
						  <>
							<CircleCheck className="w-5 h-5 mr-2" />
							{submitText}
						  </>
						)}
					  </button>
				  </div>
                </div>
                {isReceiptOcrLoading && (
                  <div 
                    className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 select-none animate-in fade-in duration-200"
                    role="alertdialog"
                    aria-modal="true"
                    aria-label="收據辨識中"
                    data-testid="receipt-ocr-loading-overlay"
                    onClick={(e) => e.stopPropagation()}
                    onMouseDown={(e) => e.stopPropagation()}
                  >
                    <div className="bg-white rounded-2xl shadow-2xl p-6 max-w-xs w-full flex flex-col items-center text-center space-y-4 animate-in zoom-in-95 duration-200">
                      <div className="relative w-16 h-16 flex items-center justify-center">
                        <div className="absolute inset-0 rounded-full border-4 border-primaryColor-200 border-t-primaryColor-600 animate-spin" />
                        <span className="text-3xl animate-pulse">🧾</span>
                      </div>
                      <div className="space-y-1">
                        <h4 className="text-base font-bold text-gray-900">正在辨識收據…</h4>
                        <p className="text-xs text-primaryColor-700 font-medium">
                          {receiptOcrStatus || 'AI 正在解析品項、金額與翻譯明細'}
                        </p>
                      </div>
                      <div className="rounded-lg bg-gray-50 border border-gray-100 p-2.5 w-full">
                        <p className="text-[11px] text-gray-500 leading-relaxed">
                          辨識完成前畫面暫時鎖定；取消後可手動輸入。
                        </p>
                      </div>
                      <button type="button" onClick={() => ocrRequestRef.current?.cancel()} className="rounded-lg border px-4 py-2 text-sm">取消辨識</button>
                    </div>
                  </div>
                )}
                {duplicateCandidates.length > 0 && (
                  <div className="fixed inset-0 z-[60] flex items-center justify-center bg-gray-900/75 p-4">
                    <div className="w-full max-w-md rounded-xl bg-white p-6 shadow-2xl">
                      <h4 className="text-lg font-bold text-gray-800">可能重複的支出</h4>
                      <p className="mt-2 text-sm text-gray-600">找到相同分類、金額、幣別與付款人的支出。確認後仍可儲存這筆新資料。</p>
                      <ul className="mt-4 max-h-56 space-y-2 overflow-y-auto">
                        {duplicateCandidates.map(candidate => {
                          const date = expenseTimestampToDate(candidate.timestamp);
                          return (
                            <li key={candidate.id} className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-gray-700">
                              <p className="font-semibold">{candidate.description}</p>
                              <p>{date ? date.toLocaleDateString('zh-TW') : '日期不明'} · {candidate.payerName === SELF_PAYER_KEY ? '各自付款' : getDisplayName(candidate.payerName)} · {candidate.currency} {Number(candidate.originalAmount).toLocaleString()}</p>
                            </li>
                          );
                        })}
                      </ul>
                      <div className="mt-6 flex justify-end gap-3">
                        <button type="button" onClick={() => setDuplicateCandidates([])} className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">取消／返回修改</button>
                        <button type="button" onClick={() => { setDuplicateCandidates([]); saveExpense(true); }} className="rounded-lg bg-primaryColor-600 px-4 py-2 text-sm font-semibold text-white hover:bg-primaryColor-700">仍要儲存</button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
        });
        
		/**
         * 成員管理 Modal (核心邏輯獨立)
         */
        const MemberManagementModal = memo(({ currentUserId, members, customMembers, defaultSharesConfig, isMemberModalOpen, setIsMemberModalOpen, saveMembers, handleSaveDefaultShares, handleDeleteMember, isLoading, getDisplayName, isReadOnly, groupMembers, groupOwner, inviteUserByEmail, removeGroupMember, migrateMemberID }) => { // <-- MODIFIED: Add migrateMemberID
            const [memberInput, setMemberInput] = useState('');
            const [tempDefaultShares, setTempDefaultShares] = useState({});
            // NEW: 內部訊息狀態
            const [modalMessage, setModalMessage] = useState(null); 
            
            // NEW: 選擇要替換目標的狀態
            const [nameToReplace, setNameToReplace] = useState(null); // <-- NEW
            const [availableUidsForReplace, setAvailableUidsForReplace] = useState([]); // <-- NEW

            useEffect(() => {
                if (isMemberModalOpen) {
                    const initialShares = defaultShares(members, defaultSharesConfig);
                    // Opening supplies a new member/default-share snapshot, so the modal must synchronously reset its independent draft.
                    // eslint-disable-next-line react-hooks/set-state-in-effect
                    setTempDefaultShares(initialShares);
                    setMemberInput('');
                    setModalMessage(null); // NEW: 開啟時清除訊息
                    
                    // NEW: 計算可替換的目標 UID
					const allUIDs = groupMembers.filter(uid => 
						// 這裡只需要判斷是否為「可替換的目標帳號」，不需要再檢查 customMembers
						uid.length > 20 && uid !== currentUserId
					);
					setAvailableUidsForReplace(allUIDs);
                    setNameToReplace(null);
                }
            }, [isMemberModalOpen, members, defaultSharesConfig, groupMembers, customMembers, currentUserId]); // <-- MODIFIED: 增加依賴
            
			
			// 只處理「一般成員名稱」→ 加到分帳成員名單
			const handleAddMemberByName = async (name) => {
			  if (isReadOnly) {
                setModalMessage('❌ 唯讀模式下無法新增成員。'); 
                return;
              }

			  const trimmedName = name.trim();
              setModalMessage(null); // 清除舊訊息

			  if (
				trimmedName &&
				trimmedName !== currentUserId &&
				!customMembers.includes(trimmedName)
			  ) {
				const newMemberList = [...customMembers, trimmedName];
				await saveMembers(newMemberList);
                setModalMessage(`✅ 已新增分帳成員: ${trimmedName}`); 
			  } else if (trimmedName === currentUserId) {
				setModalMessage('❌ 不能將自己的用戶 ID 新增為成員。'); 
			  } else if (customMembers.includes(trimmedName)) {
                setModalMessage(`⚠️ 成員 ${trimmedName} 已存在於分帳清單。`); 
              }
			};

			// 共用：判斷是名稱還是 Email
			const handleSubmitMemberInput = async () => {
			  if (isReadOnly) {
				setModalMessage('❌ 唯讀模式下無法新增或邀請成員。'); 
				return;
			  }

			  const input = memberInput.trim();
			  if (!input) return;

              setModalMessage(null); // 清除舊訊息

			  if (input.includes('@')) {
				// Email → 邀請共享成員
				await inviteUserByEmail(input, setModalMessage); // 傳遞 setModalMessage
			  } else {
				// 一般成員名稱
				await handleAddMemberByName(input);
			  }

			  setMemberInput('');
			};
            
            const handleTempShareChange = (name, delta) => {
                setTempDefaultShares(prev => {
                    const currentShares = prev[name] || 0;
                    const newShares = Math.max(0, currentShares + delta);
                    return {
                        ...prev,
                        [name]: newShares,
                    };
                });
            };
            
            const handleTempInputChange = (name, value) => {
                const shareCount = parseInt(value, 10);
                if (shareCount >= 0 || value === '') {
                    setTempDefaultShares(prev => ({
                        ...prev,
                        [name]: shareCount || 0
                    }));
                }
            };
            
            const handleMemberDeleteWrapper = async (member) => {
                if (isReadOnly) {
                    setModalMessage('❌ 唯讀模式下無法刪除成員。'); 
                    return;
                }
                await handleDeleteMember(member, setModalMessage); // 傳遞 setModalMessage
            };
            
            const handleSaveDefaultSharesWrapper = async (tempShares) => {
                await handleSaveDefaultShares(tempShares, setModalMessage); // 傳遞 setModalMessage
            };
            
            // NEW: 處理替換/轉移按鈕
            const handleReplaceMember = (oldName, newId) => {
                // 呼叫 App 層級的遷移函式
                migrateMemberID(oldName, newId, setModalMessage); 
                setNameToReplace(null); // 關閉選擇 UI
                setIsMemberModalOpen(false); // 遷移成功後關閉整個 Modal
            };

            const { isPresent: isMemberModalPresent, isEntering: isMemberModalEntering, isExiting: isMemberModalExiting } = useAnimatedPresence(isMemberModalOpen);
            if (!isMemberModalPresent) return null;

            return (
              // 應用 force-gpu 到背景層
              <div className={`app-modal-backdrop items-start overflow-y-auto ${isMemberModalEntering ? 'app-modal-backdrop--enter' : ''} ${isMemberModalExiting ? 'app-modal-backdrop--exit' : ''}`} onMouseDown={(event) => { if (event.target === event.currentTarget) setIsMemberModalOpen(false); }}>
                  {/* 修正：將 max-w-2xl 的 max-h 改為 h-full，並確保 flex-col 垂直佈局 */}
                  <div role="dialog" aria-modal="true" aria-label="管理分帳成員與預設份數" className={`app-modal-surface bg-white rounded-xl w-full max-w-2xl shadow-2xl my-4 h-full sm:h-auto sm:max-h-[95vh] flex flex-col force-gpu ${isMemberModalEntering ? 'app-modal-surface--enter' : ''} ${isMemberModalExiting ? 'app-modal-surface--exit' : ''}`}>
                      {/* 頂部：固定標題 (flex-shrink-0) */}
                      <div className="p-6 border-b flex justify-between items-center flex-shrink-0">
                          <h3 className="text-xl font-bold text-gray-800">
                            管理分帳成員與預設份數 {isReadOnly && <span className="text-red-500 ml-2">(唯讀)</span>}
                          </h3>
                          <button onClick={() => setIsMemberModalOpen(false)} className="p-2 rounded-full hover:bg-gray-100 text-gray-600 transition hover:scale-110 transform" aria-label="關閉視窗">
                              <X className="w-6 h-6" />
                          </button>
                      </div>
                      
                      {/* 修正：中間內容：可滾動 (flex-1 overflow-y-auto) */}
                      <div className="p-6 space-y-6 flex-1 overflow-y-auto">
                            {/* NEW: 內部訊息顯示區 */}
                            {modalMessage && (
                                <div className={`p-3 rounded-lg text-sm font-semibold ${modalMessage.startsWith('❌') ? 'bg-red-100 text-red-700' : (modalMessage.startsWith('⚠️') ? 'bg-yellow-100 text-yellow-700' : 'bg-green-100 text-green-700')}`}>
                                    {modalMessage}
                                </div>
                            )}
                            
                            {/* NEW: 替換選擇 UI */}
                            {nameToReplace && (
                                <div className="border border-red-300 p-4 rounded-lg bg-red-50">
                                    <h4 className="font-semibold text-lg mb-2 text-red-700">
                                        將「{getDisplayName(nameToReplace)}」替換為哪個帳號？
                                    </h4>
                                    
                                    <div className="flex gap-2 flex-wrap">
                                        {availableUidsForReplace.length === 0 ? (
                                            <p className="text-sm text-red-500">
                                                目前沒有可供替換的用戶 ID（請先透過 Email 邀請新的共享成員）。
                                            </p>
                                        ) : (
                                            availableUidsForReplace.map(uid => (
                                                <button
                                                    key={`replace-target-${uid}`}
                                                    onClick={() => handleReplaceMember(nameToReplace, uid)}
                                                    disabled={isLoading || isReadOnly}
                                                    className="px-3 py-1 text-sm rounded-lg text-white bg-red-500 hover:bg-red-600 transition disabled:bg-gray-400"
                                                >
                                                    替換為 {getDisplayName(uid)}
                                                </button>
                                            ))
                                        )}
                                        <button
                                            onClick={() => setNameToReplace(null)}
                                            className="px-3 py-1 text-sm rounded-lg text-gray-700 bg-gray-200 hover:bg-gray-300 transition"
                                        >
                                            取消替換
                                        </button>
                                    </div>
                                </div>
                            )}

							{/* 成員管理 + 共享權限（合併版） */}
							<div className="border p-4 rounded-lg bg-gray-50 flex-shrink-0">
							  <h4 className="font-semibold text-lg mb-2 flex items-center text-primaryColor-700">
								<Users className="w-5 h-5 mr-2" />
								管理分帳成員與共享權限 {isReadOnly && <span className="text-red-500 ml-2">(唯讀)</span>}
							  </h4>

							  {/* 單一輸入框：名稱 or Email */}
							  <div className="flex gap-2 items-center mb-2">
								<input
								  type="text"
								  value={memberInput}
								  onChange={(e) => setMemberInput(e.target.value)}
								  onKeyDown={(e) => {
									if (e.key === 'Enter') {
									  e.preventDefault();
									  handleSubmitMemberInput();
									}
								  }}
								  placeholder="輸入名稱或Email"
								  className="flex-grow border border-gray-300 rounded-lg p-3 focus:ring-primaryColor-500 focus:border-primaryColor-500 disabled:bg-gray-100"
								  disabled={isLoading || isReadOnly}
								/>
								<button
								  onClick={handleSubmitMemberInput}
								  className={
									'flex-shrink-0 px-4 py-3 rounded-lg text-white font-semibold transition hover:scale-105 transform ' +
									(memberInput.trim() === '' || isLoading || isReadOnly
									  ? 'bg-gray-400 cursor-not-allowed'
									  : 'bg-primaryColor-600 hover:bg-primaryColor-700')
								  }
								  disabled={memberInput.trim() === '' || isLoading || isReadOnly}
								>
								  加入
								</button>
							  </div>

							  <p className="text-xs text-gray-500 mb-3">
								以Email加入，為可編輯成員。
							  </p>

							  {/* 目前有編輯權限的成員列表 */}
							  <div className="mt-1 text-xs text-gray-600">
								<p className="font-semibold mb-1">目前有編輯權限的成員：</p>

								{groupMembers && groupMembers.length === 0 ? (
								  <p className="text-gray-400">尚無成員（只有你自己）。</p>
								) : (
								  <div className="space-y-2">
									{groupMembers && groupMembers.map((uid) => (
									  <SwipeDeleteRow
										key={uid}
										label={`左滑移除 ${getDisplayName(uid)}`}
										disabled={isReadOnly || uid === groupOwner}
										onDelete={() => removeGroupMember(uid, setModalMessage)}
									  >
										<div className="flex items-center rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm">
										  {getDisplayName(uid)}
										  {uid === groupOwner && <span className="ml-1 text-[11px] font-semibold text-primaryColor-600">（擁有者）</span>}
										</div>
									  </SwipeDeleteRow>
									))}
								  </div>
								)}
							  </div>
							</div>

                          {/* 現有成員列表 */}
                          <div>
                              <h4 className="font-semibold text-lg mb-3 text-gray-700">設定所有成員的預設份數 {isReadOnly && <span className="text-red-500 ml-2">(唯讀)</span>}</h4>
                              <div className="grid grid-cols-2 gap-x-4 gap-y-2 mb-3 text-sm font-semibold text-gray-600 border-b pb-2">
                                <span>成員名稱</span>
                                <span className="flex items-center justify-between">預設份數</span>
                              </div>
                              <div className="space-y-2 max-h-64 pr-2">
                                  {members.map(member => {
                                      // NEW: 判斷是否為自訂名稱 (非 UID)
                                      const isCustomName = member !== currentUserId && !groupMembers.includes(member) && member.length < 20;
                                      
										return (
                                          <SwipeDeleteRow
                                            key={member}
                                            label={`左滑刪除 ${getDisplayName(member)}`}
                                            disabled={isLoading || isReadOnly || member === currentUserId}
                                            onDelete={() => handleMemberDeleteWrapper(member)}
                                          >
                                          <div className="grid grid-cols-[1fr_auto] gap-4 items-center rounded-lg border border-gray-200 bg-white p-3 shadow-sm">
                                              <span 
                                                  className={`font-medium truncate ${member === currentUserId ? 'text-primaryColor-700' : 'text-gray-800'} 
                                                    ${isCustomName && !isReadOnly ? 'cursor-pointer hover:text-red-600 hover:underline' : ''}` // ✨ NEW: 增加樣式指示可點擊
                                                  }
                                                  title={member}
                                                  onClick={() => { // ✨ NEW: 增加 onClick 處理器
                                                      if (isCustomName && !isReadOnly) {
                                                          setNameToReplace(member);
                                                      }
                                                  }}
                                              >
                                                  {getDisplayName(member)}
                                                  {isCustomName && <span className="ml-2 text-red-500 text-xs font-normal"></span>}
                                              </span>
                                              <div className="flex items-center space-x-2 flex-shrink">
                                                
                                                <button
                                                    onClick={() => handleTempShareChange(member, -1)}
                                                    type="button"
                                                    className="p-1.5 bg-red-50 text-red-600 rounded-lg transition hover:scale-105 transform hover:bg-red-100 shadow-sm border border-red-200 disabled:opacity-50"
                                                    aria-label="減少份數"
                                                    disabled={isReadOnly}
                                                >
                                                    <Minus className="w-5 h-5" />
                                                </button>
                                                
                                                <input
                                                    key={`shares-input-${member}`} 
                                                    type="number"
                                                    min="0"
                                                    value={tempDefaultShares[member] === 0 ? 0 : tempDefaultShares[member] || 1}
                                                    onChange={(e) => handleTempInputChange(member, e.target.value)}
                                                    placeholder="1"
                                                    className="w-16 border border-gray-300 rounded-lg p-2 text-center focus:ring-primaryColor-500 focus:border-primaryColor-500 disabled:bg-gray-100"
                                                    disabled={isLoading || isReadOnly}
                                                />
                                                
                                                <button
                                                    onClick={() => handleTempShareChange(member, 1)}
                                                    type="button"
                                                    className="p-1.5 bg-green-50 text-green-600 rounded-lg transition hover:scale-105 transform hover:bg-green-100 shadow-sm border border-green-200 disabled:opacity-50"
                                                    aria-label="增加份數"
                                                    disabled={isReadOnly}
                                                >
                                                    <Plus className="w-5 h-5" />
                                                </button>
                                                
                                                <span className="text-gray-500">份</span>
                                               
                                              </div>
                                          </div>
                                          </SwipeDeleteRow>
                                      );
                                  })}
                              </div>
                          </div>
                      </div>
                      {/* 底部：固定儲存按鈕 (flex-shrink-0) */}
                      <div className="p-6 border-t flex justify-end flex-shrink-0">
                          <button
                              onClick={() => handleSaveDefaultSharesWrapper(tempDefaultShares)}
                              disabled={isLoading || isReadOnly}
                              className={
                                "flex items-center px-6 py-3 rounded-full text-white font-semibold transition hover:scale-105 transform duration-150 shadow-md " +
                                ((isLoading || isReadOnly)
                                  ? "bg-gray-400 cursor-not-allowed"
                                  : "bg-primaryColor-600 hover:bg-primaryColor-700 hover:shadow-lg")
                              }
                          >
                              <CircleCheck className="w-5 h-5 mr-2" />
                              儲存預設份數
                          </button>
                      </div>
                  </div>
              </div>
            );
        });
		
        /**
         * 主要的 App 元件
         */
        const App = () => {
          // Do this before any state is initialized so a root refresh never
          // commits a frame for the wrong collection or the wrong URL.
          const ownBookBootstrap = canonicalizeCachedOwnBookUrl();
          // --- 應用程式狀態 ---
          const [db, setDb] = useState(() => ownBookBootstrap ? getFirestoreWithPersistentCache(getFirebaseApp()) : null);
          // Do not construct Auth synchronously for an offline own-book boot.
          // Firestore serializes its local-cache read on the same AsyncQueue as
          // FirebaseAuthCredentialsProvider's initial Auth-state callback. On
          // Safari, restoring that callback while offline can take ~20 seconds,
          // which otherwise puts getDocsFromCache behind it.
          const [auth, setAuth] = useState(null);
          const [userId, setUserId] = useState(() => ownBookBootstrap?.uid || null);
          const [authReady, setAuthReady] = useState(() => Boolean(ownBookBootstrap));
          const [isGuest, setIsGuest] = useState(false); // NEW: 追蹤是否為匿名訪客
          const [isAuthModalOpen, setIsAuthModalOpen] = useState(false); // NEW: 控制 AuthModal 顯示
		  const [isQuickActionsOpen, setIsQuickActionsOpen] = useState(false);
          const [isReceiptScanning, setIsReceiptScanning] = useState(false);
          const [receiptScanStatus, setReceiptScanStatus] = useState('');
          const receiptCancelRef = useRef(null);
          const [userProfiles, setUserProfiles] = useState({});
		  const [lastExchangeUpdate, setLastExchangeUpdate] = useState(null);
          const [liveExchangeRates, setLiveExchangeRates] = useState(DEFAULT_EXCHANGE_RATES);
		  const [defaultCurrency] = useState(DEFAULT_CURRENCY);
		  const [copyMessage, setCopyMessage] = useState('');
		  const toastController = useMemo(
			() => createTimedMessageController({ setMessage: setCopyMessage }),
			[]
		  );
		  const setToastMessage = useCallback((message) => toastController.show(message), [toastController]);
		  useEffect(() => () => toastController.clear(), [toastController]);
          
          const [currentCollectionId, setCurrentCollectionId] = useState(() => ownBookBootstrap?.uid || null); // 目前正在檢視的 groupId
          const [linkedBookCode, setLinkedBookCode] = useState(() => ownBookBootstrap
              ? { id: ownBookBootstrap.uid, code: ownBookBootstrap.ownShortCode } : null);
          const [groupBookCode, setGroupBookCode] = useState(null);
          const currentCollectionShortCode = (linkedBookCode?.id === currentCollectionId && linkedBookCode.code)
              || (groupBookCode?.id === currentCollectionId && groupBookCode.code) || null;
          const [manualShareLink, setManualShareLink] = useState(null);
          const [sharingBookId, setSharingBookId] = useState(null);
          const shareRequestRef = useRef(null);
		  // Do not paint collection-scoped state until both listeners have
		  // hydrated the exact collection requested by the current URL.
		  const [groupSnapshotCollectionId, setGroupSnapshotCollectionId] = useState(null);
		  const [expensesSnapshotCollectionId, setExpensesSnapshotCollectionId] = useState(null);
		  const [groupOwner, setGroupOwner] = useState(null);                   // 群組擁有者 uid
		  const [groupMembers, setGroupMembers] = useState([]);                 // 群組成員 uid 清單

		  // MODIFIED: 訪客模式 (isGuest) 或不在群組成員清單中都視為唯讀
		  const isReadOnly = isGuest || !groupMembers.includes(userId); 
		
		  const [inviteEmail, setInviteEmail] = useState(''); // 用來輸入要邀請的 email
		  const [groupName, setGroupName] = useState('分帳記帳簿');     // 顯示在上方標題的名稱
		  const [isEditingGroupName, setIsEditingGroupName] = useState(false); 
		  const [groupNameInput, setGroupNameInput] = useState('分帳記帳簿'); // 編輯時使用
		  const [groupBooks, setGroupBooks] = useState([]);
		  // A rename can race an already-running account-book query. Keep the
		  // requested name until the current group listener receives its server ack.
		  const pendingGroupBookNamesRef = useRef(new Map());
		  const [isGroupBooksLoading, setIsGroupBooksLoading] = useState(false);
		  const [isCreatingGroupBook, setIsCreatingGroupBook] = useState(false);
		  const [isGroupBookMenuOpen, setIsGroupBookMenuOpen] = useState(false);
		  const [newGroupBookName, setNewGroupBookName] = useState('');
          
          // ✨ NEW: 搜尋關鍵字狀態
          const [searchKeyword, setSearchKeyword] = useState('');

          // ✨ MODIFIED: 匯率換算器狀態 (Source and Target)
          const initialConverterSourceCurrency = localStorage.getItem('lastConverterSourceCurrency') || DEFAULT_CURRENCY;
          // 左邊幣值 (Source): 讀取 localStorage 或預設 TWD
          const [converterSourceCurrency, setConverterSourceCurrency] = useState(initialConverterSourceCurrency); 
          // 右邊幣值 (Target): 預設 TWD，不讀取 localStorage
          const [converterTargetCurrency, setConverterTargetCurrency] = useState(DEFAULT_CURRENCY); 
          const [converterAmount, setConverterAmount] = useState('');

          // --- 0. 匯率換算器來源幣別持久化 ---
          // 只有 Source Currency (左邊) 需要記錄
          useEffect(() => {
              if (converterSourceCurrency) {
                  localStorage.setItem('lastConverterSourceCurrency', converterSourceCurrency);
              }
          }, [converterSourceCurrency]);

          const [expenses, setExpenses] = useState([]);
		  const [recycleBinExpenses, setRecycleBinExpenses] = useState([]);
          const sortedRecycleBinExpenses = useMemo(
            () => sortRecycleBinRecordsNewestFirst(recycleBinExpenses),
            [recycleBinExpenses],
          );
          const [isRecycleBinModalOpen, setIsRecycleBinModalOpen] = useState(false);
		  const receiptOcrInputRef = useRef(null);
		  const [pendingRecycleBinExpenseIds, setPendingRecycleBinExpenseIds] = useState(() => new Set());
          const [luggage, setLuggage] = useState([]);
          const [isLuggageModalOpen, setIsLuggageModalOpen] = useState(false);
          const [isLuggageItemsModalOpen, setIsLuggageItemsModalOpen] = useState(false);
          const [newLuggageName, setNewLuggageName] = useState('');
          const [newLuggageOwnerId, setNewLuggageOwnerId] = useState('');
          const [editingLuggageId, setEditingLuggageId] = useState('');
          const [editingLuggageName, setEditingLuggageName] = useState('');
          const [customMembers, setCustomMembers] = useState([]); 
          const [defaultSharesConfig, setDefaultSharesConfig] = useState({}); 
          const [members, setMembers] = useState([]); 
          
		  const ensureDefaultGroup = useCallback(async (_db, uid) => {
		    if (!_db || !uid) return null;

		    const groupId = uid; // 先用 uid 當 groupId
		    const groupRef = doc(_db, `artifacts/${appId}/groups/${groupId}`);
		    const snap = await getDoc(groupRef);

		    if (!snap.exists()) {
			  await setDoc(groupRef, {
			    owner: uid,
			    members: [uid],
			    createdAt: serverTimestamp(),
				name: '分帳記帳簿',
			  });
		    }
		    return groupId;
		  }, []);

		  // 已登入使用者可切換自己建立或受邀加入的帳本；訪客維持分享連結唯讀模式。
		  useEffect(() => {
		    if (!db || !userId || isGuest) {
		      // Auth/database availability is external; clear its previous account-book snapshot before rendering a signed-out view.
		      // eslint-disable-next-line react-hooks/set-state-in-effect
		      setGroupBooks([]);
		      return;
		    }

		    let cancelled = false;
		    const loadGroupBooks = async () => {
		      setIsGroupBooksLoading(true);
		      const groupsRef = collection(db, `artifacts/${appId}/groups`);
		      const [ownedResult, memberResult] = await Promise.allSettled([
		        getDocs(query(groupsRef, where('owner', '==', userId))),
		        getDocs(query(groupsRef, where('members', 'array-contains', userId))),
		      ]);

		      const owned = ownedResult.status === 'fulfilled'
		        ? ownedResult.value.docs.map((groupDoc) => ({ id: groupDoc.id, data: groupDoc.data() }))
		        : [];
		      const invited = memberResult.status === 'fulfilled'
		        ? memberResult.value.docs.map((groupDoc) => ({ id: groupDoc.id, data: groupDoc.data() }))
		        : [];

		      // 規則若不允許 list query，至少保留目前可讀帳本，避免讓既有分享連結失去畫面。
		      if (!owned.length && !invited.length && currentCollectionId) {
		        try {
		          const currentSnap = await getDoc(doc(db, `artifacts/${appId}/groups/${currentCollectionId}`));
		          if (currentSnap.exists()) {
		            invited.push({ id: currentSnap.id, data: currentSnap.data() });
		          }
		        } catch (loadError) {
		          console.warn('載入目前帳本作為列表 fallback 失敗：', loadError);
		        }
		      }

		      if (cancelled) return;
		      let books = buildGroupBookList({ userId, owned, invited });
		      pendingGroupBookNamesRef.current.forEach((pendingName, id) => {
		        books = renameGroupBookInList(books, id, pendingName);
		      });
		      setGroupBooks(books);
		      if (ownedResult.status === 'rejected' && memberResult.status === 'rejected') {
		        console.warn('帳本列表查詢被拒絕，僅顯示目前可讀帳本。', ownedResult.reason, memberResult.reason);
		      }
		      setIsGroupBooksLoading(false);
		    };

		    loadGroupBooks().catch((loadError) => {
		      console.error('載入帳本列表失敗：', loadError);
		      if (!cancelled) setIsGroupBooksLoading(false);
		    });
		    return () => { cancelled = true; };
		  }, [db, userId, isGuest, currentCollectionId]);
				  
          const [expenseModalState, setExpenseModalState] = useState({
              isOpen: false,
              editingExpense: null,
              isEditing: false,
              isReceiptOcr: false,
			  receiptImageFile: null,
          });
          
          const [confirmModalState, setConfirmModalState] = useState({
              isOpen: false,
              title: '',
              message: '',
              confirmText: '確認',
              confirmColor: 'red',
              onConfirm: () => {},
          });

          const [isMemberModalOpen, setIsMemberModalOpen] = useState(false);
          const [isLoading, setIsLoading] = useState(false);
          const [isSettling, setIsSettling] = useState(false);
          const settlingRef = useRef(false);
          const [error, setError] = useState(null);
          const [isOnline, setIsOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine);
          const [hasPendingExpenseWrites, setHasPendingExpenseWrites] = useState(false);
          const offlineSyncStatus = getOfflineSyncStatus({ isOnline, hasPendingWrites: hasPendingExpenseWrites });
        
		// 錯誤訊息自動消失
		useEffect(() => {
		  if (!error) return;

		  const timer = setTimeout(() => {
			// This external timer is the lifecycle boundary for transient UI feedback and must clear it when it expires.
			setError(null);
		  }, 3000); // 3 秒清除

		  return () => clearTimeout(timer);
		}, [error]);

          // --- 1. Firebase 初始化與驗證（支援 /g/短代碼） ---
          useEffect(() => {
            if (!firebaseConfig) {
              // Missing Firebase config is an external initialization failure; surface it before any auth subscription can exist.
              // eslint-disable-next-line react-hooks/set-state-in-effect
              setError('Firebase configuration is missing.');
              setAuthReady(true);
              return;
            }

            try {
              const app = getFirebaseApp();
              const _db = getFirestoreWithPersistentCache(app);

              setDb(_db);

              // Safari may take roughly 30 seconds to finish Firebase Auth's
              // IndexedDB restoration while offline. A previously verified
              // signed-in account is enough to render its own locally cached
              // book now; onAuthStateChanged below remains the authority that
              // reconciles the account once Firebase is ready.
              const initialUrl = new URL(window.location.href);
              const requestedShortCode = initialUrl.pathname.match(/\/g\/([^/?#]+)/)?.[1] || null;
              const cachedSignedInUser = readCachedSignedInUser();
              // A signed-in account normally uses its canonical /g/<short-code>
              // URL. Only use the bootstrap cache for that exact previously
              // opened book; a different shared link must never briefly render
              // an unrelated cached book.
              // The bootstrap cache is deliberately scoped to the signed-in
              // user's own book.  It used to retain the most recently viewed
              // shared-book collection ID, so an offline reload of the user's
              // own /g/<short-code> URL could keep the correct URL while
              // rendering that old shared book.
              const requestedOwnBook = requestedShortCode
                && requestedShortCode === cachedSignedInUser?.ownShortCode;
              const cachedLastBook = readLastGroupBook(cachedSignedInUser?.uid);
              const cachedOwnBookMatchesUrl = cachedSignedInUser && (
                !requestedShortCode || requestedOwnBook
              ) && !initialUrl.searchParams.has('shareId')
                && (requestedOwnBook || !cachedLastBook || cachedLastBook === cachedSignedInUser.uid);
              if (cachedOwnBookMatchesUrl) {
                setUserId(cachedSignedInUser.uid);
                setIsGuest(false);
                setCurrentCollectionId((prev) => prev || cachedSignedInUser.uid);
                setAuthReady(true);
              }

              let unsubscribe = () => {};
              let authInitializationTimer = null;
              let authInitializationFollowupTimer = null;
              const startAuthAfterCacheBootstrap = () => {
                // This is intentionally a macrotask, rather than a microtask.
                // getDocsFromCache below configures Firestore first and its Auth
                // provider observes that Auth is not initialized yet, allowing
                // its IndexedDB-only query to run before Auth restoration.
                const _auth = getFirebaseAuthWithPersistentCache(app);
                setAuth(_auth);
                const usersCollectionPath = `artifacts/${appId}/users`;
                const usersRef = collection(_db, usersCollectionPath);

                unsubscribe = onAuthStateChanged(_auth, async (user) => {
                try {
                  if (user) {
                    // Persistent user (email/password) or a converted anonymous user
                    const isAnon = user.isAnonymous; // NEW: 檢查是否為匿名用戶
                    setUserId(user.uid);
                    setIsGuest(isAnon); // NEW: 設定訪客狀態
                    // A signed-in user's own book is already known. Do not wait for any
                    // network read before rendering it: Safari can restore Firebase Auth from
                    // disk while its Firestore reads remain pending offline.
                    const initialUrl = new URL(window.location.href);
                    const hasExplicitSharedBook = initialUrl.pathname.includes('/g/') || initialUrl.searchParams.has('shareId');
                    const lastBook = !isAnon ? readLastGroupBook(user.uid) : null;
                    // Keep the loading screen until the remembered book is resolved.
                    // Publishing the default collection here would briefly paint it.
                    if (!hasExplicitSharedBook && (!lastBook || lastBook === user.uid)) {
                      setCurrentCollectionId((prev) => prev || user.uid);
                      setAuthReady(true);
                    }

                    // 1. 先幫登入者自己建立 / 補上短代碼
                    let myShortCode = null;
                    try {
                      const myDocRef = doc(usersRef, user.uid);
                      const mySnap = await getDoc(myDocRef);
                      if (mySnap.exists()) {
                        const data = mySnap.data() || {};
                        myShortCode = data.shortCode || null;
                      }
                      
                      // NEW: 只有非匿名用戶才生成短代碼
                      if (!myShortCode && !isAnon) { 
                        myShortCode = generateShortCode();
                        await setDoc(
                          myDocRef,
                          {
                            shortCode: myShortCode,
                            createdAt: serverTimestamp(),
                          },
                          { merge: true }
                        );
                      }
                    } catch (err) {
                      console.error('初始化使用者短代碼失敗：', err);
                    }

                    // 2. 解析網址：優先支援 /g/SHORT，其次舊版 ?shareId=
                    const url = new URL(window.location.href);
                    const urlParams = url.searchParams;
                    const shareId = urlParams.get('shareId');

                    let shortCodeFromPath = null;
                    const path = url.pathname || '';
                    const marker = '/g/';
                    const idx = path.indexOf(marker);
                    if (idx !== -1) {
                      const after = path.slice(idx + marker.length);
                      shortCodeFromPath = after.split('/')[0] || null;
                    }

                    let targetCollectionId = user.uid;
                    let targetShortCode = myShortCode || null;
                    
                    // If the user is anonymous, they can only view shared groups or their own temporary group.
                    // We prioritize shared links for all users (including guests).

                    if (shortCodeFromPath) {
                      try {
                        const sharedBookId = await resolveShareCode(shortCodeFromPath, shareCodeQueries(_db));
                        if (sharedBookId) {
                          targetCollectionId = sharedBookId;
                          targetShortCode = shortCodeFromPath;
                        } else if (isAnon) { // MODIFIED: 訪客模式下找不到就切回訪客預設
                            setError('找不到對應的分帳簿，已切回訪客模式。');
                        } else { // MODIFIED: 登入用戶找不到就切回自己的
                            setError('找不到對應的分帳簿，已切回自己的紀錄簿。');
                        }
                      } catch (err) {
                        console.error('依短代碼尋找分帳簿失敗：', err);
                        setError('連結載入失敗，已切回訪客模式/自己的紀錄簿。'); // MODIFIED
                      }
                    } else if (shareId) {
                      // 舊版連結：?shareId=UID 還是可以用
                      targetCollectionId = shareId;
                      if (shareId !== user.uid) targetShortCode = null;
                    }

                    if (!isAnon && !shortCodeFromPath && !shareId) {
                      targetCollectionId = await restoreLastGroupBook({
                        uid: user.uid,
                        readGroup: async groupId => {
                          const groupRef = doc(_db, `artifacts/${appId}/groups/${groupId}`);
                          const snapshot = navigator.onLine ? await getDoc(groupRef) : await getDocFromCache(groupRef);
                          return snapshot.exists() ? snapshot.data() : null;
                        },
                      });
                      if (targetCollectionId !== user.uid) targetShortCode = null;
                    }
                    
                    // NEW: 只有非匿名用戶才確保預設群組存在
                    if (!isAnon && targetCollectionId === user.uid) {
                        await ensureDefaultGroup(_db, user.uid);
                        // Returning via the bare site URL is deliberately used
                        // to avoid re-registering listeners. Once Auth has
                        // resolved the user's own short code, restore the
                        // canonical share URL without a navigation.
                        if (navigator.onLine && !shortCodeFromPath && !shareId && myShortCode) {
                          const rootPath = (url.pathname || '/').endsWith('/')
                            ? (url.pathname || '/')
                            : `${url.pathname}/`;
                          window.history.replaceState(null, '', `${rootPath}g/${myShortCode}`);
                        }
                    }


                    // Auth can replace an anonymous guest while they are
                    // viewing a shared link.  At this point the URL has been
                    // resolved for the newly signed-in user, so retaining the
                    // previous guest collection creates a split state: the
                    // address points at the user's own /g/<code>, while the
                    // UI still renders the old shared book.  The resolved
                    // target is authoritative after a successful sign-in.
                    setCurrentCollectionId(targetCollectionId);
                    setLinkedBookCode(targetShortCode ? { id: targetCollectionId, code: targetShortCode } : null);
                    cacheSignedInUser(user, {
                      // Never allow a shared-book visit to overwrite the
                      // authenticated user's offline bootstrap target.
                      collectionId: user.uid,
                      shortCode: myShortCode,
                      ownShortCode: myShortCode,
                    });
                    
                  } else {
                    clearCachedSignedInUser();
                    // User is signed out. Sign in anonymously for guest view.
                    // (TG Mini App 內跟瀏覽器一樣匿名看、登入用 email/password)
                    const anonUserCredential = await signInAnonymously(_auth);
                    const anonUser = anonUserCredential.user;

                    setUserId(anonUser.uid);
                    setIsGuest(true); // NEW: 設為訪客
                    
                    // --- 沿用已有的 URL 解析邏輯 ---
                    const url = new URL(window.location.href);
                    const urlParams = url.searchParams;
                    const shareId = urlParams.get('shareId');

                    let shortCodeFromPath = null;
                    const path = url.pathname || '';
                    const marker = '/g/';
                    const idx = path.indexOf(marker);
                    if (idx !== -1) {
                        const after = path.slice(idx + marker.length);
                        shortCodeFromPath = after.split('/')[0] || null;
                    }
                    
                    let targetCollectionId = anonUser.uid; // Default to anon's temporary group
                    let targetShortCode = null; 

                    if (shortCodeFromPath) {
                        try {
                            const sharedBookId = await resolveShareCode(shortCodeFromPath, shareCodeQueries(_db));
                            if (sharedBookId) {
                                targetCollectionId = sharedBookId;
                                targetShortCode = shortCodeFromPath;
                            } else {
                                setError('找不到對應的分帳簿，已切回訪客模式。');
                            }
                        } catch (err) {
                            console.error('依短代碼尋找分帳簿失敗：', err);
                            setError('連結載入失敗，已切回訪客模式。');
                        }
                    } else if (shareId) {
                        targetCollectionId = shareId;
                    }

                    setCurrentCollectionId(targetCollectionId);
                    setLinkedBookCode(targetShortCode ? { id: targetCollectionId, code: targetShortCode } : null);
                  }
                } catch (e) {
                    // Handle anonymous sign-in failure (e.g., Firebase config issue)
                    console.error('Auth error during sign-in/anonymous fallback:', e);
                    setUserId(null);
                    setIsGuest(false);
                    setError(`認證失敗，應用程式無法運作: ${e.message}`);
                } finally {
                  setAuthReady(true);
                }
                });
              };

              if (ownBookBootstrap) {
                // The data-loading effect runs later in this same commit. Give it
                // one event-loop turn to configure Firestore and enqueue the
                // IndexedDB query before registering Firebase Auth. A second
                // zero-delay task is sequencing, not a user-visible timeout.
                authInitializationTimer = window.setTimeout(() => {
                  authInitializationFollowupTimer = window.setTimeout(startAuthAfterCacheBootstrap, 0);
                }, 0);
              } else {
                startAuthAfterCacheBootstrap();
              }

              return () => {
                if (authInitializationTimer !== null) window.clearTimeout(authInitializationTimer);
                if (authInitializationFollowupTimer !== null) window.clearTimeout(authInitializationFollowupTimer);
                unsubscribe();
              };
            } catch (e) {
              setError(`Firebase initialization failed: ${e.message}`);
              setAuthReady(true);
            }
          }, []);

		// --- 監聽目前 group 的 owner / members ---
		useEffect(() => {
		  if (!db || !currentCollectionId) return;

		  const groupDocRef = doc(db, `artifacts/${appId}/groups/${currentCollectionId}`);

		  const unsub = onSnapshot(
			groupDocRef,
			(snap) => {
		  if (snap.exists()) {
				const data = snap.data();
				const owner = data.owner || null;
				const members = Array.isArray(data.members) ? data.members : [];
                setGroupBookCode(data.shortCode ? { id: currentCollectionId, code: data.shortCode } : null);

				// owner 也確保在 members 裡（避免 owner 不見）
				const mergedMembers = members.includes(owner)
				  ? members
				  : [...members, owner].filter(Boolean);
				  
				const nameFromDb = data.name || '分帳記帳簿';

				setGroupOwner(owner);
				setGroupMembers(mergedMembers);
				setGroupName(nameFromDb);
				setGroupNameInput(nameFromDb);
				if (userId && !isGuest) {
				  const pendingName = pendingGroupBookNamesRef.current.get(currentCollectionId) || null;
				  setGroupBooks((previous) => {
				    const merged = mergeGroupBookSnapshot({
				      books: previous,
				      userId,
				      id: currentCollectionId,
				      data,
				      pendingName,
				      acknowledgePending: !snap.metadata.hasPendingWrites,
				    });
				    if (merged.pendingName) pendingGroupBookNamesRef.current.set(currentCollectionId, merged.pendingName);
				    else pendingGroupBookNamesRef.current.delete(currentCollectionId);
				    return merged.books;
				  });
				}
			  } else {
				console.warn("Group doc not found:", currentCollectionId);
                setGroupBookCode(null);
				setGroupOwner(null);
				setGroupMembers([]);
				setGroupName('分帳記帳簿');
				setGroupNameInput('分帳記帳簿');
			  }
			  setGroupSnapshotCollectionId(currentCollectionId);
			},
			(err) => {
			  console.error("Error listening group doc:", err);
			  setGroupOwner(null);
			  setGroupMembers([]);
			  setGroupSnapshotCollectionId(currentCollectionId);
			}
		  );

		  return () => unsub();
		}, [db, currentCollectionId, userId, isGuest]);

		// 開始編輯群組名稱（只有成員可以編）
		const startEditGroupName = () => {
		  if (isReadOnly) return; // 非成員不能改
		  setGroupNameInput(groupName || '分帳記帳簿');
		  setIsEditingGroupName(true);
		};

		// 取消修改
		const cancelEditGroupName = () => {
		  setIsEditingGroupName(false);
		  setGroupNameInput(groupName || '分帳記帳簿');
		};

		// 儲存名稱到 Firestore
		const saveGroupName = async () => {
		  if (!db || !currentCollectionId) return;
		  if (isReadOnly) return;

		  const trimmed = (groupNameInput || '').trim() || '未命名記帳簿';

		  try {
			setIsLoading(true);
			setError(null);

			const groupRef = doc(db, `artifacts/${appId}/groups/${currentCollectionId}`);
			pendingGroupBookNamesRef.current.set(currentCollectionId, trimmed);
			await setDoc(
			  groupRef,
			  {
				name: trimmed,
			  },
			  { merge: true }
			);

			setGroupName(trimmed);
			setGroupNameInput(trimmed);
			setGroupBooks((previous) => renameGroupBookInList(previous, currentCollectionId, trimmed));
			setIsEditingGroupName(false);
		  } catch (e) {
			pendingGroupBookNamesRef.current.delete(currentCollectionId);
			console.error('saveGroupName error:', e);
			setError(`更新紀錄簿名稱失敗：${e.message}`);
		  } finally {
			setIsLoading(false);
		  }
		};

		const switchGroupBook = useCallback(async (nextGroupId) => {
		  if (!nextGroupId || !db || isGuest) return;
          rememberGroupBook(userId, nextGroupId);
          window.history.replaceState(null, '', manualBookUrl(window.location.href));
          if (nextGroupId === currentCollectionId) return;
		  setError(null);
		  setGroupOwner(null);
		  setGroupMembers([]);
		  setCurrentCollectionId(nextGroupId);
		  // 已儲存的群組代碼由對應帳本的 snapshot 帶回。
		  setLinkedBookCode(null);
		  if (nextGroupId === userId) {
		    try {
		      const userSnap = await getDoc(doc(db, `artifacts/${appId}/users/${userId}`));
		      setLinkedBookCode({ id: nextGroupId, code: userSnap.data()?.shortCode || null });
		    } catch (switchError) {
		      console.warn('讀取預設帳本分享代碼失敗：', switchError);
		    }
		  }
		}, [db, userId, isGuest, currentCollectionId]);

		const createGroupBook = useCallback(async (event) => {
		  event.preventDefault();
		  const groupBook = createNewGroupBook(newGroupBookName, userId);
		  if (!groupBook || !db || isGuest || isLoading) return;

		  try {
		    setIsLoading(true);
		    setError(null);
		    const groupRef = doc(collection(db, `artifacts/${appId}/groups`));
		    await setDoc(groupRef, { ...groupBook, createdAt: serverTimestamp() });
		    setGroupBooks((previous) => [...previous, {
		      id: groupRef.id,
		      name: groupBook.name,
		      role: 'owner',
		    }].sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant') || a.id.localeCompare(b.id)));
		    setNewGroupBookName('');
		    setIsCreatingGroupBook(false);
		    setGroupOwner(null);
		    setGroupMembers([]);
		    setCurrentCollectionId(groupRef.id);
            rememberGroupBook(userId, groupRef.id);
            window.history.replaceState(null, '', manualBookUrl(window.location.href));
		    setLinkedBookCode(null);
		    setToastMessage(`已建立「${groupBook.name}」`);
		  } catch (createError) {
		    console.error('建立新帳本失敗：', createError);
		    setError(`建立新帳本失敗：${createError.message}`);
		  } finally {
		    setIsLoading(false);
		  }
		}, [db, userId, isGuest, isLoading, newGroupBookName, setError, setIsLoading, setToastMessage]);

        const leaveCurrentGroupBook = () => {
          if (!db || !userId || isGuest || isLoading || !currentCollectionId) return;
          if (!isOnline) { setError('請恢復連線後再退出帳本。'); return; }
          if (!canLeaveCurrentBook) return;
          const leavingId = currentCollectionId;
          openConfirmModal('退出帳本',
            `確定退出「${groupName}」嗎？帳本與既有記帳、分帳及未結清款項都會保留。退出後如需重新加入，請擁有者再次邀請。`,
            async () => {
              closeConfirmModal();
              setIsLoading(true);
              setError(null);
              try {
                // Prepare a fallback before revoking access, so failure cannot
                // strand the user in a book they have already left.
                const remainingBooks = groupBooks.filter(book => book.id !== leavingId);
                let nextBook = remainingBooks[0];
                if (!nextBook) {
                  const id = await ensureDefaultGroup(db, userId);
                  nextBook = { id, name: '分帳記帳簿', role: 'owner' };
                  remainingBooks.push(nextBook);
                }
                await leaveGroupBook({
                  uid: userId,
                  groupRef: doc(db, `artifacts/${appId}/groups/${leavingId}`),
                  transact: callback => runTransaction(db, callback),
                });
                setGroupBooks(remainingBooks);
                setGroupOwner(null);
                setGroupMembers([]);
                setCurrentCollectionId(nextBook.id);
                setLinkedBookCode(null);
                rememberGroupBook(userId, nextBook.id);
                window.history.replaceState(null, '', manualBookUrl(window.location.href));
                setIsGroupBookMenuOpen(false);
                setToastMessage('已退出帳本，既有記帳與分帳資料已保留。');
              } catch (leaveError) {
                setError(`退出帳本失敗：${leaveError.message}`);
              } finally { setIsLoading(false); }
            }, '確認退出', 'red');
        };
		const deleteCurrentGroupBook = () => {
          if (!isOnline) { setError('請恢復連線後再永久刪除帳本。'); return; }
		  if (!canDeleteGroupBook({ userId, groupOwner, isGuest }) || !db || !currentCollectionId || isLoading) {
		    setError('只有帳本擁有者可以刪除帳本。');
		    return;
		  }

		  const [warning, finalConfirmation] = createGroupDeletionConfirmationSteps(groupName);
		  const executeDeletion = async () => {
		    closeConfirmModal();
		    setIsLoading(true);
		    setError(null);
		    try {
		      await deleteGroupBookDataThenCleanup({
		        deleteFirestoreData: async () => {
		          const groupRef = doc(db, `artifacts/${appId}/groups/${currentCollectionId}`);
		          const groupSnap = await getDoc(groupRef);
		          if (!groupSnap.exists() || groupSnap.data()?.owner !== userId) {
		            throw new Error('帳本不存在，或您已不再是擁有者。');
		          }

                  const plan = createGroupDeletionPlan({ appId, groupId: currentCollectionId });
                  // Preserve the group until all children and their referenced images
                  // are cleaned. Failed batches remain discoverable for a retry.
                  for (const collectionPath of [plan.expensesPath, plan.recycleBinPath, plan.settingsPath]) {
                    while (true) {
                      const snapshot = await getDocs(query(collection(db, collectionPath), limit(400)));
                      if (snapshot.empty) break;
                      const records = snapshot.docs.map(entry => {
                        const data = entry.data();
                        return collectionPath === plan.recycleBinPath ? (data.expense || {}) : data;
                      });
                      await deleteRecordsWithImages({
                        records, appId, groupId: currentCollectionId,
                        removeImage: removeReceiptImage,
                        removeRecords: async () => {
                          const batch = writeBatch(db);
                          snapshot.docs.forEach(entry => batch.delete(entry.ref));
                          await batch.commit();
                        },
                      });
                    }
                  }
                  await deleteDoc(groupRef);
                  return { safeImagePaths: [] };
                },
		        chooseNextBook: async () => {
		          const remainingBooks = groupBooks.filter((book) => book.id !== currentCollectionId);
		          if (remainingBooks.length) return { remainingBooks, nextBook: remainingBooks[0] };
		          const nextGroupId = await ensureDefaultGroup(db, userId);
		          const nextBook = { id: nextGroupId, name: '分帳記帳簿', role: 'owner' };
		          return { remainingBooks: [nextBook], nextBook };
		        },
		        applyUiTransition: ({ remainingBooks, nextBook }) => {
		          setGroupBooks(remainingBooks);
		          setGroupOwner(null);
		          setGroupMembers([]);
		          setCurrentCollectionId(nextBook.id);
                  rememberGroupBook(userId, nextBook.id);
                  window.history.replaceState(null, '', manualBookUrl(window.location.href));
		          setLinkedBookCode(null);
		          setIsGroupBookMenuOpen(false);
		          setToastMessage('帳本已刪除。');
		        },
		        deleteImages: async (imagePaths) => {
		          const { getStorage, storageRef, deleteObject } = await _getStorage();
		          const storage = getStorage(getFirebaseApp());
		          const imageResults = await Promise.allSettled(
		            imagePaths.map((path) => deleteObject(storageRef(storage, path)))
		          );
		          return {
		            deleted: imageResults.filter((result) => result.status === 'fulfilled').length,
		            failed: imageResults.filter((result) => result.status === 'rejected').length,
		          };
		        },
		        onBackgroundCleanupStart: () => setToastMessage('帳本已刪除；收據圖片正在背景清理。'),
		        onBackgroundCleanupDone: ({ deleted, failed }) => {
		          setToastMessage(`帳本已刪除。收據圖片：已刪除 ${deleted}，未刪除 ${failed}。`);
		        },
		        onBackgroundCleanupError: (storageError) => {
		          console.warn('刪除帳本收據圖片失敗：', storageError);
		          setToastMessage('帳本已刪除，但部分收據圖片未刪除。');
		        },
		      });
		    } catch (deleteError) {
		      console.error('刪除帳本失敗：', deleteError);
		      setError(`刪除帳本失敗：${deleteError.message}`);
		    } finally {
		      setIsLoading(false);
		    }
		  };

		  openConfirmModal(warning.title, warning.message, () => {
		    closeConfirmModal();
		    openConfirmModal(finalConfirmation.title, finalConfirmation.message, executeDeletion, '永久刪除', 'red');
		  }, '繼續', 'red');
		};

          const saveLuggage = async (event) => {
            event.preventDefault();
            if (!db || !currentCollectionId || isReadOnly || isLoading) return;
            try {
              const item = createLuggageItem({
                name: newLuggageName,
                ownerId: newLuggageOwnerId,
                existing: luggage,
                id: `luggage-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              });
              setIsLoading(true);
              await setDoc(doc(db, getGroupLuggageDocPath(currentCollectionId)), { list: [...luggage, item] }, { merge: true });
              setNewLuggageName(''); setNewLuggageOwnerId('');
              setToastMessage(`已新增行李箱「${item.name}」`);
            } catch (saveError) {
              setError(`儲存行李箱失敗：${saveError.message}`);
            } finally { setIsLoading(false); }
          };

          const renameLuggage = async (item) => {
            if (!db || !currentCollectionId || isReadOnly || isLoading) return;
            try {
              const replacement = createLuggageItem({ name: editingLuggageName, ownerId: item.ownerId, existing: luggage.filter((entry) => entry.id !== item.id), id: item.id });
              setIsLoading(true);
              await setDoc(doc(db, getGroupLuggageDocPath(currentCollectionId)), { list: luggage.map((entry) => entry.id === item.id ? replacement : entry) }, { merge: true });
              setEditingLuggageId(''); setEditingLuggageName('');
              setToastMessage('行李箱名稱已更新。');
            } catch (renameError) {
              setError(`更新行李箱失敗：${renameError.message}`);
            } finally { setIsLoading(false); }
          };

          const requestDeleteLuggage = (item) => {
            if (!db || !currentCollectionId || isReadOnly || isLoading) return;
            const plan = buildLuggageDeletionPlan({ luggageId: item.id, expenses });
            openConfirmModal(
              '刪除行李箱',
              `確定刪除「${item.name}」嗎？${plan.affectedCount ? `將解除 ${plan.affectedCount} 筆商品的行李箱指派，支出不會刪除。` : '目前沒有商品指派至此行李箱。'}`,
              async () => {
                closeConfirmModal();
                setIsLoading(true); setError(null);
                try {
                  for (const expenseBatch of plan.batches) {
                    const batch = writeBatch(db);
                    expenseBatch.forEach((expense) => batch.update(doc(db, `${getGroupExpensesPath(currentCollectionId)}/${expense.id}`), { luggageId: '', taxRefund: { ...expense.taxRefund, luggageId: '' } }));
                    await batch.commit();
                  }
                  await setDoc(doc(db, getGroupLuggageDocPath(currentCollectionId)), { list: luggage.filter((entry) => entry.id !== item.id) }, { merge: true });
                  setToastMessage(`已刪除行李箱，${plan.affectedCount} 筆商品已改為未指定。`);
                } catch (deleteError) {
                  setError(`刪除行李箱失敗：已解除部分指派時可重新開啟後再確認。${deleteError.message}`);
                } finally { setIsLoading(false); }
              },
              '確認刪除', 'red',
            );
          };

          // --- 2. 獲取所有公共暱稱 ---
          useEffect(() => {
            if (!authReady || !db) return;
            
            const profilesCollectionPath = `artifacts/${appId}/public_profiles`;
            const profilesRef = collection(db, profilesCollectionPath);

            const unsubscribeProfiles = onSnapshot(profilesRef, (snapshot) => {
                const profiles = {};
                snapshot.forEach(docSnap => {
					const data = docSnap.data() || {};
					const uid = data.uid || docSnap.id;           // ✅ doc.id 就是 uid
					const displayName = data.displayName || data.email; // ✅ 沒暱稱就退回 email
					if (uid && displayName) {
					  profiles[uid] = displayName;
					}
                });
                setUserProfiles(profiles);
            }, (err) => {
                console.error("Error listening to user profiles:", err);
            });

            return () => unsubscribeProfiles();
          }, [authReady, db]);

          // --- 3. 獲取實時匯率 ---
          useEffect(() => {
			fetchExchangeRates().then(result => {
				setLiveExchangeRates(result.rates);
				setLastExchangeUpdate(result.lastUpdate);
			});
		  }, []);

			// 登出（改用 confirm modal，而不是 window.confirm）
          // --- Modal 開關 ---
          const openConfirmModal = useCallback((title, message, onConfirm, confirmText = '確認', confirmColor = 'red') => {
              setConfirmModalState({
                  isOpen: true,
                  title,
                  message,
                  confirmText,
                  confirmColor,
                  onConfirm,
              });
          }, []);

          const closeConfirmModal = useCallback(() => {
              setConfirmModalState(prev => ({ ...prev, isOpen: false }));
          }, []);

			const logout = useCallback(() => {
			  if (!auth) return;

				  const onConfirm = async () => {
					closeConfirmModal();
					try {
					  clearCachedSignedInUser();
					  await signOut(auth);
				  // Note: signOut will trigger onAuthStateChanged to run the anonymous login fallback
				  setExpenses([]);
				  setCustomMembers([]);
				  setDefaultSharesConfig({});
				} catch (e) {
				  setError(`登出失敗: ${e.message}`);
				}
			  };

			  openConfirmModal(
				'確認登出',
				'您確定要登出嗎？',
				onConfirm
			  );
			}, [
			  auth,
			  openConfirmModal,
			  closeConfirmModal,
			  setExpenses,
			  setCustomMembers,
			  setDefaultSharesConfig,
			  setError
			]);

          // --- 4. 數據獲取 (Firestore 監聽) ---
          useEffect(() => {
            // FIX: 只要不是完全未就緒，就允許載入 (即使是訪客模式，也需要 userId 和 currentCollectionId)
            if (!authReady || !db || !currentCollectionId || !userId) return; 

            const expensesCollectionPath = getGroupExpensesPath(currentCollectionId);
			const expensesRef = collection(db, expensesCollectionPath);
			// A bootstrap record is created only for a persistent signed-in user and
			// only for that user's canonical /g/<short-code> URL.  Therefore this
			// cache read is both collection-scoped and identity-scoped: it can never
			// make a shared link render the account owner's cached expenses.
			const canHydrateVerifiedOwnBookFromCache = Boolean(
			  ownBookBootstrap
			  && ownBookBootstrap.uid === currentCollectionId
			  && ownBookBootstrap.ownShortCode === currentCollectionShortCode
			);

			let disposed = false;
			const applyExpensesSnapshot = (snapshot) => {
			  if (disposed) return;
			  setHasPendingExpenseWrites(snapshot.metadata.hasPendingWrites);
			  // navigator.onLine is only an interface hint on Safari. Firestore
			  // explicitly marks a cached-only snapshot, which is the reliable
			  // state to show after an offline reload.
			  setIsOnline(!snapshot.metadata.fromCache);
			  const fetchedExpenses = snapshot.docs.map(docSnap => {
				const data = docSnap.data();
				const timestamp = data.timestamp ? data.timestamp.toDate() : null;

				const originalAmount = data.originalAmount !== undefined ? data.originalAmount : data.amount;
				const currency = data.currency || DEFAULT_CURRENCY;
				const exchangeRate = data.exchangeRate || (DEFAULT_EXCHANGE_RATES[currency] || 1.0);
				const amountInTWD = data.amountInTWD !== undefined ? data.amountInTWD : originalAmount * exchangeRate;

				return {
				  id: docSnap.id,
				  ...data,
				  originalAmount: typeof originalAmount === 'number' ? originalAmount : parseFloat(originalAmount || 0),
				  currency: currency,
				  exchangeRate: exchangeRate,
				  amountInTWD: typeof amountInTWD === 'number' ? amountInTWD : parseFloat(amountInTWD || 0),
				  shares: data.shares || {},
				  timestamp: timestamp,
				};
			  });
			  setExpenses(fetchedExpenses);
			  setExpensesSnapshotCollectionId(currentCollectionId);
			};

			// Do not wait for a network-backed listener to decide whether its cache
			// is usable. Safari can hold that listener while Auth restores offline;
			// this direct IndexedDB read returns immediately when the exact own-book
			// collection is present, while the listener below continues reconciliation.
			if (canHydrateVerifiedOwnBookFromCache) {
			  getDocsFromCache(expensesRef).then(applyExpensesSnapshot).catch(() => {
				// No complete local query result: retain the loading gate rather than
				// showing an unknown or unrelated collection.
			  });
			}

			const unsubscribeExpenses = onSnapshot(expensesRef, { includeMetadataChanges: true }, applyExpensesSnapshot, (err) => {
              console.error(`Error listening to expenses in collection ${currentCollectionId}:`, err);
              if (err.code === 'permission-denied') {
                  setError(`權限不足：無法讀取此分享連結對應的紀錄簿（ID: ${currentCollectionId}）。請洽擁有者確認權限。`);
              } else {
                  setError(`資料同步失敗: ${err.message}`);
              }
              setExpenses([]);
              setHasPendingExpenseWrites(false);
			  setExpensesSnapshotCollectionId(currentCollectionId);
            });

			const recycleBinPath = getGroupRecycleBinPath(currentCollectionId);
			const unsubscribeRecycleBin = onSnapshot(collection(db, recycleBinPath), (snapshot) => {
			  setRecycleBinExpenses(snapshot.docs.map(recycleDoc => ({ id: recycleDoc.id, ...recycleDoc.data() })));
			});

            const membersDocPath = getGroupMembersDocPath(currentCollectionId);
			const membersDocRef = doc(db, membersDocPath);

            const unsubscribeMembers = onSnapshot(membersDocRef, (docSnap) => {
                if (docSnap.exists()) {
                    const data = docSnap.data();
                    const list = Array.isArray(data.list) ? data.list : [];
                    const shares = data.defaultShares || {};
                    
                    setCustomMembers(list);
                    setDefaultSharesConfig(shares); 
                } else {
                    setCustomMembers([]);
                    setDefaultSharesConfig({}); 
                }
            }, (err) => {
                console.error("Error listening to members settings:", err);
            });

            const luggageDocRef = doc(db, getGroupLuggageDocPath(currentCollectionId));
            const unsubscribeLuggage = onSnapshot(luggageDocRef, (docSnap) => {
              setLuggage(normalizeLuggageList(docSnap.exists() ? docSnap.data()?.list : []));
            }, (err) => {
              console.error('Error listening to luggage settings:', err);
              setLuggage([]);
            });

			return () => {
				disposed = true;
				unsubscribeExpenses();
				unsubscribeRecycleBin();
              unsubscribeMembers();
              unsubscribeLuggage();
            };
          }, [authReady, db, currentCollectionId, userId]); // FIX: Add userId dependency

		  // 開啟帳本時清理逾期回收桶；每個 batch 最多 400 個 document，保留 Firestore 500 操作餘裕。
		  useEffect(() => {
			if (!db || !currentCollectionId || isReadOnly || !isOnline || recycleBinExpenses.length === 0) return;
			let cancelled = false;
			const cleanupExpiredRecycleBin = async () => {
			  const plan = buildExpiredRecycleBinCleanupPlan({ records: recycleBinExpenses });
			  if (plan.batches.length === 0) return;
			  try {
                for (const records of plan.batches) {
                  if (cancelled) return;
                  await deleteRecordsWithImages({
                    records: records.map(record => record.expense || {}), appId, groupId: currentCollectionId,
                    removeImage: removeReceiptImage,
                    removeRecords: async () => {
                      const batch = writeBatch(db);
                      records.forEach(record => batch.delete(doc(db, getGroupRecycleBinPath(currentCollectionId), record.id)));
                      await batch.commit();
                    },
                  });
                }
			  } catch (cleanupError) {
				console.warn('清理逾期回收桶失敗：', cleanupError);
			  }
			};
			cleanupExpiredRecycleBin();
			return () => { cancelled = true; };
		  }, [db, currentCollectionId, isReadOnly, isOnline, recycleBinExpenses]);

		  // --- 5. 衍生成員清單 ---
			useEffect(() => {
			  const currentMembers = buildExpenseMemberList({
				groupMembers,
				customMembers,
				expenses,
				ownerId: groupOwner,
				currentUserId: userId,
				collectionId: currentCollectionId,
				isGuest,
			  });

			  // Firestore-backed member lists and historical expense participants are external inputs; synchronize their merged snapshot.
			  // eslint-disable-next-line react-hooks/set-state-in-effect
			  setMembers(currentMembers);
			}, [currentCollectionId, customMembers, isGuest, groupMembers, groupOwner, userId, expenses]);

          const getInitialShares = useCallback(
            () => defaultShares(members, defaultSharesConfig),
            [members, defaultSharesConfig],
          );

		  // --- UI 輔助 ---
          const getDisplayName = useCallback(
            memberId => expenseMemberDisplayName(memberId, {
              profiles: userProfiles, userId, account: auth?.currentUser, collectionId: currentCollectionId,
            }),
            [userId, auth, currentCollectionId, userProfiles],
          );

          const getPayerLabel = useCallback((payerName) => {
            return payerName === SELF_PAYER_KEY ? '各自付款' : getDisplayName(payerName);
          }, [getDisplayName]);

          const startAdd = useCallback(() => {
            if (isReadOnly) {
                setError('您正在瀏覽共享紀錄簿，無法進行修改。請切換回您的私有紀錄簿。');
                return;
            }
            setExpenseModalState({
                isOpen: true,
                editingExpense: null,
                isEditing: false,
                isReceiptOcr: false,
				receiptImageFile: null,
            });
          }, [isReadOnly]);

          const startReceiptOcr = useCallback(() => {
            if (isReadOnly) {
                setError('您正在瀏覽共享紀錄簿，無法進行修改。請切換回您的私有紀錄簿。');
                return;
            }
            receiptOcrInputRef.current?.click();
          }, [isReadOnly]);

		  useEffect(() => {
			if (!isQuickActionsOpen) return undefined;

			const closeOnEscape = (event) => {
				if (event.key === 'Escape') setIsQuickActionsOpen(false);
			};
			window.addEventListener('keydown', closeOnEscape);
			return () => window.removeEventListener('keydown', closeOnEscape);
		  }, [isQuickActionsOpen]);

          const handleReceiptImageSelected = useCallback((event) => {
            const file = event.target.files?.[0];
            // 讓使用者取消後或下一次選相同圖片時，仍能正確觸發 change。
            event.target.value = '';
            if (!file) return;
            if (!file.type.startsWith('image/')) {
              setError('請選擇圖片檔。');
              return;
            }
            if (file.size > 20 * 1024 * 1024) {
              setError('圖片檔案請小於 20MB。');
              return;
            }
            setIsReceiptScanning(true);
            setReceiptScanStatus('正在辨識收據並預填欄位…');
            setExpenseModalState({
                isOpen: true,
                editingExpense: null,
                isEditing: false,
                isReceiptOcr: true,
                receiptImageFile: file,
            });
          }, []);
          
          const startEdit = useCallback((expense) => {
             if (isReadOnly) {
                setError('您正在瀏覽共享紀錄簿，無法進行修改。請切換回您的私有紀錄簿。');
                return;
             }
             setExpenseModalState({
                isOpen: true,
                editingExpense: expense,
                isEditing: true,
                isReceiptOcr: false,
				receiptImageFile: null,
             });
          }, [isReadOnly]);

          const closeExpenseModal = useCallback(() => {
            setIsReceiptScanning(false);
            setExpenseModalState({
                isOpen: false,
                editingExpense: null,
                isEditing: false,
                isReceiptOcr: false,
				receiptImageFile: null,
            });
            setError(null);
          }, []);

          // --- 6. 支出 CRUD ---

          const deleteExpense = useCallback(async (expense) => {
            if (isReadOnly) {
                setError('唯讀模式下無法刪除。');
                return;
            }
            if (!db) return;
            const expenseId = typeof expense === 'string' ? expense : expense?.id;
            if (!expenseId) return;

            const onConfirm = async () => {
                closeConfirmModal();
                setIsLoading(true);
                setError(null);
                try {
                    const docPath = `${getGroupExpensesPath(currentCollectionId)}/${expenseId}`;
                    const batch = writeBatch(db);
                    batch.set(doc(db, getGroupRecycleBinPath(currentCollectionId), expenseId), createRecycleBinRecord({ expense: { ...expense, id: expenseId }, deletedAt: serverTimestamp() }));
                    batch.delete(doc(db, docPath));
                    await batch.commit();
                } catch (e) {
                    console.error("Error deleting document: ", e);
                    setError(`刪除支出失敗: ${e.message}`);
                } finally {
                    setIsLoading(false);
                }
            };
            
            openConfirmModal('移至回收桶', '這筆支出會在回收桶保留 30 天，可隨時還原。', onConfirm);
          }, [db, currentCollectionId, isReadOnly, openConfirmModal, closeConfirmModal, setError, setIsLoading]);

          const clearAllExpenses = useCallback(async () => {
              if (isReadOnly) {
                  setError('唯讀模式下無法清除資料。');
                  return;
              }
              if (!db) return;

              const onConfirm = async () => {
                  closeConfirmModal();
                  setIsLoading(true);
                  setError(null);
                  try {
                      const expensesCollectionPath = getGroupExpensesPath(currentCollectionId);
                      const snapshot = await getDocs(collection(db, expensesCollectionPath));

                      for (let index = 0; index < snapshot.docs.length; index += 200) {
                          const batch = writeBatch(db);
                          snapshot.docs.slice(index, index + 200).forEach(docSnap => {
                              const expense = { id: docSnap.id, ...(docSnap.data() || {}) };
                              batch.set(doc(db, getGroupRecycleBinPath(currentCollectionId), docSnap.id), createRecycleBinRecord({ expense, deletedAt: serverTimestamp() }));
                              batch.delete(docSnap.ref);
                          });
                          await batch.commit();
                      }
                  } catch (e) {
                      console.error("Error clearing all documents: ", e);
                      setError(`清除所有資料失敗: ${e.message}`);
                  } finally {
                      setIsLoading(false);
                  }
              };

              openConfirmModal(
                  '確認清除所有支出', 
                  '您確定要將此記帳簿中的所有支出移至回收桶嗎？可在 30 天內還原。',
                  onConfirm
              );
          }, [db, currentCollectionId, isReadOnly, openConfirmModal, closeConfirmModal, setError, setIsLoading]);

		  const restoreRecycleBinExpense = useCallback(async (record) => {
			if (isReadOnly || !db || !record?.id || !record.expense) return;
			setPendingRecycleBinExpenseIds(previous => new Set(previous).add(record.id));
			await waitForMotionExit(150);
			setIsLoading(true);
			try {
			  const batch = writeBatch(db);
			  const { id: _ignoredId, ...expenseData } = record.expense;
			  batch.set(doc(db, getGroupExpensesPath(currentCollectionId), record.id), expenseData);
			  batch.delete(doc(db, getGroupRecycleBinPath(currentCollectionId), record.id));
			  await batch.commit();
			} catch (restoreError) {
			  console.error('還原回收桶支出失敗：', restoreError);
			  setError(`還原支出失敗: ${restoreError.message}`);
			  setPendingRecycleBinExpenseIds(previous => { const next = new Set(previous); next.delete(record.id); return next; });
			} finally { setIsLoading(false); }
		  }, [db, currentCollectionId, isReadOnly, setError, setIsLoading]);

		  const permanentlyDeleteRecycleBinExpense = useCallback((record) => {
			if (!isOnline) { setError('請恢復連線後再永久刪除支出。'); return; }
			if (isReadOnly || !db || !record?.id) return;
			openConfirmModal('永久刪除支出', '永久刪除後無法還原，收據圖片也會一併刪除。', async () => {
			  closeConfirmModal();
			  setPendingRecycleBinExpenseIds(previous => new Set(previous).add(record.id));
			  await waitForMotionExit(150);
			  setIsLoading(true);
			  try {
                await deleteRecordsWithImages({
                  records: [record.expense || {}], appId, groupId: currentCollectionId,
                  removeImage: removeReceiptImage,
                  removeRecords: () => deleteDoc(doc(db, getGroupRecycleBinPath(currentCollectionId), record.id)),
                });
			} catch (deleteError) {
			  console.error('永久刪除回收桶支出失敗：', deleteError);
			  setError(`永久刪除支出失敗: ${deleteError.message}`);
			  setPendingRecycleBinExpenseIds(previous => { const next = new Set(previous); next.delete(record.id); return next; });
			  } finally { setIsLoading(false); }
			});
		  }, [db, currentCollectionId, isReadOnly, isOnline, openConfirmModal, closeConfirmModal, setError, setIsLoading]);

          // --- 7. 成員管理 ---
          const saveMembers = useCallback(async (newMemberList) => {
            if (isReadOnly) return;
            if (!db) return;

            setIsLoading(true);
            setError(null);
            try {
                const docPath = getGroupMembersDocPath(currentCollectionId);
                const membersDocRef = doc(db, docPath);

                const sanitizedList = Array.from(new Set(
                    newMemberList.filter(name => name.trim() !== '' && name !== currentCollectionId)
                ));

                const currentShares = Object.fromEntries(
                    Object.entries(defaultShares(members, defaultSharesConfig))
                        .filter(([, share]) => share !== 1 && share >= 0),
                );

                await setDoc(membersDocRef, { list: sanitizedList, defaultShares: currentShares }, { merge: false });
            } catch (e) {
                console.error("Error saving members:", e);
                setError(`儲存成員清單失敗: ${e.message}`);
            } finally {
                setIsLoading(false);
            }
          }, [db, currentCollectionId, isReadOnly, members, defaultSharesConfig, setError, setIsLoading]);

			// 透過 email 邀請使用者加入這個群組（有編輯權）
			// NEW: 傳入 setModalMessage
			const inviteUserByEmail = useCallback(
			  async (emailToInviteRaw, setModalMessage) => { 
				if (!db || !currentCollectionId || isReadOnly) return;
				const emailToInvite = (emailToInviteRaw || '').trim().toLowerCase();
				if (!emailToInvite) return;

				setIsLoading(true);
				setError(null);

				try {
				  // 1) 用 email 找 public_profiles
				  const profilesRef = collection(db, `artifacts/${appId}/public_profiles`);
				  const q = query(profilesRef, where('email', '==', emailToInvite), limit(1));
				  const snap = await getDocs(q);

				  if (snap.empty) {
					setModalMessage('❌ 找不到使用這個 Email 註冊的帳號，請對方先在這個系統登入一次。'); // 使用 Modal Message
					return;
				  }

				  const profileData = snap.docs[0].data();
				  const invitedUid = profileData.uid;
				  const invitedDisplayName =
					profileData.displayName || profileData.email || emailToInvite;

				  if (!invitedUid) {
					setError('這個 Email 的使用者資料異常，請稍後再試。'); 
					return;
				  }

				  // 2) 檢查是否已經是成員：如果是，提示就好，不要重複加入
				  if (groupMembers.includes(invitedUid)) {
					setModalMessage(`❌ 「${getDisplayName(invitedUid)}」已經是這本記帳簿的成員了。`); // <-- MODIFIED
					return;
				  }

				  // 3) 把 uid 加進 group.members
				  const groupRef = doc(db, `artifacts/${appId}/groups/${currentCollectionId}`);
				  await updateDoc(groupRef, {
					members: arrayUnion(invitedUid),
				  });

				  // 4) 把他也加入「分帳成員名單」（settings/members.list）
				  if (!customMembers.includes(invitedUid)) {
				    const newMemberList = [...customMembers, invitedUid];
				    await saveMembers(newMemberList);
				  }

				  // ✅ NEW: 如果「舊自訂名稱」剛好等於新帳號 displayName → 直接自動替換
				  // 判斷條件：customMembers 內存在同名字串，且它看起來是「舊自訂名稱」(非 uid)
				  const sameNicknameOldNameExists =
				    customMembers.includes(invitedDisplayName) &&
				    typeof invitedDisplayName === 'string' &&
				    invitedDisplayName.length < 20 &&        // 你的 UI 判斷 custom name 的方式
				    invitedDisplayName !== invitedUid &&
				    invitedDisplayName !== currentCollectionId;

				  if (sameNicknameOldNameExists) {
				    // 自動合併：不跳確認
				    // This callback is created later in the same stable component scope.
				    // eslint-disable-next-line react-hooks/immutability
				    await migrateMemberID(invitedDisplayName, invitedUid, setModalMessage, { skipConfirm: true });
				    // 合併後不需要再提示手動替換
				  } else {
				    // 不同暱稱或沒有舊名稱 → 維持原本行為（不同就手動替換）
				    // 你可以保留提示（可選）
				  }

				  // 5) 清空輸入框 and Success Message
				  setInviteEmail('');
				  setModalMessage(`✅ 已成功邀請成員: ${invitedDisplayName}`);
				  console.log(
					`已邀請成員 ${invitedDisplayName} (${invitedUid}) 並加入分帳成員名單`
				  );
				} catch (e) {
				  console.error('inviteUserByEmail error:', e);
				  setError(`邀請成員失敗: ${e.message}`); 
				} finally {
				  setIsLoading(false);
				}
			  },
			  [db, currentCollectionId, customMembers, saveMembers, groupMembers, userProfiles, getDisplayName, isReadOnly, setError, setIsLoading]
			);

			// 從群組中移除成員（同時從分帳成員名單中移除）
			// NEW: 傳入 setModalMessage，讓移除成功的訊息顯示在 Modal 內部
			const removeGroupMember = useCallback(
			  (memberUid, setModalMessage) => {
				if (isReadOnly) return;

				// 不允許移除 owner
				if (memberUid === groupOwner) {
				  setError('無法移除擁有者。如需變更，請先移轉或建立新的記帳簿。');
				  return;
				}

				const onConfirm = async () => {
				  closeConfirmModal();
				  try {
					setIsLoading(true);
					setError(null);

					// 1) 從 group.members 移除
					const groupRef = doc(db, `artifacts/${appId}/groups/${currentCollectionId}`);
					await updateDoc(groupRef, {
					  members: arrayRemove(memberUid),
					});

					// 2) 從分帳成員列表移除
					const newMemberList = customMembers.filter(id => id !== memberUid);
					await saveMembers(newMemberList);
                    if (setModalMessage) setModalMessage(`🗑️ 已移除共享成員: ${getDisplayName(memberUid)}`);

				  } catch (e) {
					console.error('removeGroupMember error:', e);
					setError(`移除成員失敗：${e.message}`);
				  } finally {
					setIsLoading(false);
				  }
				};

				openConfirmModal(
				  '確認移除共享成員',
				  `確定要移除成員「${getDisplayName(memberUid)}」嗎？`,
				  onConfirm
				);
			  },
			  [
				db,
				currentCollectionId,
				isReadOnly,
				groupOwner,
				customMembers,
				saveMembers,
				openConfirmModal,
				closeConfirmModal,
				getDisplayName,
				setError,
				setIsLoading
			  ]
			);

          // NEW: 讓 handleDeleteMember 回傳訊息給 Modal
          const handleDeleteMember = useCallback(async (nameToDelete, setModalMessage) => {
            if (isReadOnly) return;
            
            const onConfirm = async () => {
                closeConfirmModal();
                const newMemberList = customMembers.filter(name => name !== nameToDelete);
                await saveMembers(newMemberList);
                if (setModalMessage) setModalMessage(`🗑️ 已從分帳清單移除: ${getDisplayName(nameToDelete)}`);
            };

            openConfirmModal(
                '確認刪除成員', 
                `您確定要從成員清單中移除 ${getDisplayName(nameToDelete)} 嗎？`, 
                onConfirm
            );

          }, [customMembers, saveMembers, isReadOnly, openConfirmModal, closeConfirmModal, getDisplayName, setError, setIsLoading]);

          // NEW: 讓 handleSaveDefaultShares 回傳訊息給 Modal
          const handleSaveDefaultShares = useCallback(async (tempShares, setModalMessage) => {
            if (isReadOnly) return;
            if (!db) return;

            setIsLoading(true);
            setError(null);
            try {
                const docPath = getGroupMembersDocPath(currentCollectionId);
                const membersDocRef = doc(db, docPath);

                const sharesToSave = {};
                members.forEach(name => {
                    const share = tempShares[name]; 
                    if (share !== undefined && share >= 0) {
                        if (share !== 1) { 
                            sharesToSave[name] = share;
                        }
                    }
                });
                
                await setDoc(membersDocRef, { list: customMembers, defaultShares: sharesToSave }, { merge: false });
                setIsMemberModalOpen(false);
                if (setModalMessage) setModalMessage(`✅ 預設份數已儲存！`);
            } catch (e) {
                console.error("Error saving default shares:", e);
                setError(`儲存預設份數失敗: ${e.message}`);
            } finally {
                setIsLoading(false);
            }
          }, [db, currentCollectionId, customMembers, members, isReadOnly, setError, setIsLoading]);
          
          
			// --- 11. 成員 ID 遷移/替換功能 ---
			// options = { skipConfirm: boolean }
			const migrateMemberID = useCallback(async (oldName, newId, setModalMessage, options = {}) => {
			  const { skipConfirm = false } = options;

			  if (isReadOnly) {
				setModalMessage?.('❌ 唯讀模式下無法進行成員合併/替換操作。');
				return;
			  }
			  if (!db || !currentCollectionId || !oldName || !newId || oldName === newId) return;

			  // ✅ 改成直接讀取 group doc，避免 state 還沒更新造成誤判
			  try {
				const groupRef = doc(db, `artifacts/${appId}/groups/${currentCollectionId}`);
				const groupSnap = await getDoc(groupRef);
				const data = groupSnap.data() || {};
				const membersFromDb = Array.isArray(data.members) ? data.members : [];
				const ownerFromDb = data.owner || null;
				const merged = membersFromDb.includes(ownerFromDb) ? membersFromDb : [...membersFromDb, ownerFromDb].filter(Boolean);

				if (!merged.includes(newId)) {
				  setModalMessage?.('❌ 目標帳號（新 ID）必須是已加入本紀錄簿的用戶 ID。');
				  return;
				}
			  } catch (e) {
				console.error('讀取 group members 失敗:', e);
				setModalMessage?.(`❌ 檢查群組成員失敗：${e.message}`);
				return;
			  }

			  const doMigrate = async () => {
				setIsLoading(true);
				setError(null);

				try {
				  // --- 1) 更新 settings/members 文檔 (Transaction)
				  const membersDocPath = getGroupMembersDocPath(currentCollectionId);
				  const membersDocRef = doc(db, membersDocPath);

				  await runTransaction(db, async (transaction) => {
					const docSnap = await transaction.get(membersDocRef);
					const data = docSnap.data() || {};
					let list = Array.isArray(data.list) ? data.list : [];
					let shares = data.defaultShares || {};

					// a) list: oldName -> newId
					const oldIndex = list.findIndex((name) => name === oldName);
					if (oldIndex !== -1) {
					  list.splice(oldIndex, 1);
					  if (!list.includes(newId)) list.push(newId);
					} else {
					  // list 裡沒有 oldName 也沒關係，但如果 newId 不在 list，順便補進去
					  if (!list.includes(newId)) list.push(newId);
					}

					// b) defaultShares: oldName -> newId（合併）
					if (shares[oldName] !== undefined) {
					  shares[newId] = (shares[newId] || 0) + shares[oldName];
					  delete shares[oldName];
					}

					// 保持唯一，且避免把 groupId(owner uid) 重複塞進 list
					const sanitizedList = Array.from(new Set(
					  list.filter((name) => (name || '').trim() !== '' && name !== currentCollectionId)
					));

					transaction.set(membersDocRef, { list: sanitizedList, defaultShares: shares }, { merge: false });
				  });

				  // --- 2) 批量更新 expenses (Batch)
				  const expensesCollectionPath = getGroupExpensesPath(currentCollectionId);
				  const expensesSnapshot = await getDocs(collection(db, expensesCollectionPath));

				  let batch = writeBatch(db);
				  let updateCount = 0;
				  let batchOpCount = 0;

				  for (const docSnap of expensesSnapshot.docs) {
					const data = docSnap.data();
                    const updateData = migrateExpenseIdentity(data, oldName, newId);
                    const needsUpdate = Object.keys(updateData).length > 0;

					if (needsUpdate) {
					  batch.update(docSnap.ref, updateData);
					  updateCount++;
					  batchOpCount++;

					  if (batchOpCount >= 400) {
						await batch.commit();
						batch = writeBatch(db);
						batchOpCount = 0;
					  }
					}
				  }

				  if (batchOpCount > 0) await batch.commit();

				  setModalMessage?.(`✅ 已將「${oldName}」自動替換為「${getDisplayName(newId)}」，並同步 ${updateCount} 筆支出。`);
				} catch (e) {
				  console.error("Error migrating member ID:", e);
				  setError(`成員替換失敗: ${e.message}`);
				  setModalMessage?.(`❌ 成員替換失敗: ${e.message}`);
				} finally {
				  setIsLoading(false);
				}
			  };

			  if (skipConfirm) {
				// ✅ 自動模式：不跳確認
				await doMigrate();
				return;
			  }

			  // 原本手動模式：保留 confirm modal
			  const onConfirm = async () => {
				closeConfirmModal();
				await doMigrate();
			  };

			  const message = `確認後會將所有與「${oldName}」相關的支出記錄和設定轉移到新成員「${getDisplayName(newId)}」上。`;
			  openConfirmModal('轉移資料', message, onConfirm, '確認', 'red');

			}, [
			  db,
			  currentCollectionId,
			  isReadOnly,
			  openConfirmModal,
			  closeConfirmModal,
			  setIsLoading,
			  setError,
			  getDisplayName
			]);

          // --- 8. 清算結餘功能 ---
          const settleMemberDebt = useCallback(async (debtorId, amount, creditorId) => {
              if (settlingRef.current) return;
              if (!isOnline || hasPendingExpenseWrites) {
                  setError('請等待網路連線及支出同步完成後再結清。');
                  return;
              }
              if (isReadOnly) {
                  setError('唯讀模式下無法進行結算操作。');
                  return;
              }
              if (!db || !userId) return;

              const roundedAmount = Math.round(amount);
              if (!Number.isFinite(roundedAmount) || roundedAmount <= 0 || debtorId === creditorId) return;
              const operationId = crypto.randomUUID();

              const onConfirm = async () => {
                  if (settlingRef.current) return;
                  if (!navigator.onLine) { setError('目前離線，請恢復連線後再結清。'); return; }
                  settlingRef.current = true;
                  setIsSettling(true);
                  closeConfirmModal();
                  setIsLoading(true);
                  setError(null);
                  try {
                      const collectionPath = getGroupExpensesPath(currentCollectionId);
                      
                      const settingsPath = `artifacts/${appId}/groups/${currentCollectionId}/settings`;
                      const stateRef = doc(db, settingsPath, 'settlement-state');
                      const result = await commitSettlementOnce({
                          request: { operationId, from: debtorId, to: creditorId, amount: roundedAmount,
                            expense: {
                              description: `[結清] ${getDisplayName(debtorId)} 歸還給 ${getDisplayName(creditorId)} 欠款`,
                              creatorId: userId, appId,
                            },
                          },
                          members, stateRef,
                          operationRef: doc(db, settingsPath, `settlement-op-${operationId}`),
                          expenseRef: doc(db, collectionPath, `settlement-${operationId}`),
                          readState: () => getDocFromServer(stateRef),
                          readExpenses: () => getDocsFromServer(collection(db, collectionPath)),
                          transact: callback => runTransaction(db, callback),
                          timestamp: serverTimestamp,
                      });
                      setToastMessage(result.created ? `✅ 已新增結清記錄 TWD ${roundedAmount.toFixed(0)}！` : '這筆結清已完成，沒有重複記帳。');
                  } catch (e) {
                      console.error("Error settling debt: ", e);
                      setError(`結算失敗: ${e.message}`);
                  } finally {
                      settlingRef.current = false;
                      setIsSettling(false);
                      setIsLoading(false);
                  }
              };
              
              openConfirmModal(
                  '確認轉帳結清', 
                  `您確定 ${getDisplayName(debtorId)} 已向 ${getDisplayName(creditorId)} 支付 TWD ${roundedAmount.toFixed(0)} 並結清欠款嗎？`, 
                  onConfirm, 
                  '確認結清', 
                  'green'
              );

          }, [db, userId, currentCollectionId, isReadOnly, isOnline, hasPendingExpenseWrites, members, getDisplayName, openConfirmModal, closeConfirmModal, setToastMessage, setError, setIsLoading]);

          // --- 9. 分帳計算 ---
          const calculateBalances = useMemo(() => {
            return calculateBalancesImpl(members, expenses, { selfPayerKey: SELF_PAYER_KEY });
          }, [expenses, members]);

          // 退稅只追蹤付款人待收款項，不參與 calculateBalances / calculateSettlements。
          const pendingTaxRefundInTWD = useMemo(
            () => pendingTaxRefundTotalInTWD(expenses),
            [expenses],
          );

          const calculateSettlements = useMemo(() => {
            return calculateSettlementsImpl(calculateBalances);
          }, [calculateBalances]);

          const formatTimestamp = (timestamp) => {
            if (!timestamp) return '無日期';
            const date = timestamp instanceof Date ? timestamp : (timestamp.toDate ? timestamp.toDate() : null);
            if (!date) return '無日期';

            return date.toLocaleDateString('zh-TW', {
              year: 'numeric',
              month: 'numeric',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
            });
          };

		  // --- 計算換算結果 ---
          const convertedAmount = useMemo(() => {
              const amount = parseFloat(converterAmount) || 0;
              if (amount <= 0) return 0;
              
              // ✨ FIXED: Step 1: Convert source amount to TWD
              // 使用 liveExchangeRates，如果沒有，則使用 DEFAULT_EXCHANGE_RATES (包含硬編碼 4.5)，再沒有才用 1.0
              const rateToTWD = liveExchangeRates[converterSourceCurrency] 
                                || DEFAULT_EXCHANGE_RATES[converterSourceCurrency] // 新增備用
                                || 1.0; 
              const amountInTWD = amount * rateToTWD;

              // ✨ FIXED: Step 2: Convert TWD to target currency
              const rateToTarget = liveExchangeRates[converterTargetCurrency] 
                                   || DEFAULT_EXCHANGE_RATES[converterTargetCurrency] // 新增備用
                                   || 1.0; 
              
              if (rateToTarget === 0) return 0; // Avoid division by zero
              
              // 1 Target Currency = X TWD (rateToTarget)
              // 1 TWD = 1 / rateToTarget Target Currency
              const targetAmount = amountInTWD / rateToTarget;
              
              // 換算結果四捨五入到小數點後兩位 (為了精準度，不像分帳只取整數)
              return parseFloat(targetAmount.toFixed(2));

          }, [converterAmount, converterSourceCurrency, converterTargetCurrency, liveExchangeRates]);

			// --- 渲染 ---
			const currentUserLabel = userId ? getDisplayName(userId) : '';
			const isViewingOwn = isViewingOwnGroupBook({
			  userId,
			  currentCollectionId,
			  groupOwner,
			  isGuest,
			}); // 使用者的預設帳本不必等待 group snapshot 才能判定

            const copyBookLink = useCallback(async (id, url) => {
              let clipboard;
              try { clipboard = navigator.clipboard; } catch { /* Try the legacy fallback. */ }
              if (await copyShareUrl(url, { clipboard, document })) {
                setManualShareLink(null);
                setToastMessage('✨ 分享連結已複製！');
              } else {
                setManualShareLink({ id, url });
                setToastMessage('無法自動複製，請長按下方連結複製。');
              }
            }, [setToastMessage]);

			const handleCopyShareLink = useCallback(async () => {
              if (!userId || isGuest) {
                setToastMessage('請登入後再分享帳本。');
                return;
              }
              if (!db || !currentCollectionId) {
                setToastMessage('帳本尚未載入，請稍後再試。');
                return;
              }
              if (shareRequestRef.current) {
                setToastMessage('正在準備分享連結，請稍候。');
                return;
              }

              const id = currentCollectionId;
              const href = window.location.href;
              shareRequestRef.current = id;
              setSharingBookId(id);
              setManualShareLink(null);
              try {
                let code = currentCollectionShortCode;
                if (!code) {
                  const account = await getDoc(doc(db, `artifacts/${appId}/users/${id}`));
                  code = account.data()?.shortCode;
                }
                if (!code && id !== userId) {
                  const groupRef = doc(db, `artifacts/${appId}/groups/${id}`);
                  code = await ensureGroupShortCode({
                    userId,
                    readGroup: async () => (await getDoc(groupRef)).data(),
                    ...shareCodeQueries(db, getDocsFromServer),
                    saveIfMissing: candidate => runTransaction(db, async tx => {
                      const group = (await tx.get(groupRef)).data();
                      if (group?.shortCode) return group.shortCode;
                      if (!Array.isArray(group?.members) || !group.members.includes(userId)) {
                        throw new Error('只有帳本成員可以建立分享連結。');
                      }
                      tx.update(groupRef, { shortCode: candidate });
                      return candidate;
                    }),
                  });
                }
                if (!code) {
                  setToastMessage('尚未取得此帳本的分享代碼，請重新連線後再試。');
                  return;
                }
                setLinkedBookCode({ id, code });
                await copyBookLink(id, shareLinkUrl(href, code));
              } catch (error) {
                const message = !navigator.onLine ? '請連線後再取得分享連結。'
                  : error.code === 'permission-denied' ? '只有帳本成員可以建立分享連結。'
                  : error.code ? '目前無法取得分享連結，請稍後再試。'
                  : error.message || '目前無法取得分享連結，請稍後再試。';
                setToastMessage(message);
              } finally {
                shareRequestRef.current = null;
                setSharingBookId(null);
              }
			}, [db, userId, currentCollectionId, currentCollectionShortCode, isGuest, copyBookLink, setToastMessage]);

			// 返回自己的記帳簿（加入 confirm modal）
			const handleReturnToOwn = useCallback(() => {
			  if (!userId) return;

			  const onConfirm = () => {
				closeConfirmModal();
				// This deliberately mirrors opening the bare site URL, which is the
				// Safari flow already verified to open the user's own book. Do not
				// touch Firestore, React group state, or the cached share code here.
				const ownBookUrl = new URL(window.location.href);
				const shareMarker = '/g/';
				const shareIndex = ownBookUrl.pathname.indexOf(shareMarker);
				const rootPath = shareIndex === -1
				  ? ownBookUrl.pathname
				  : ownBookUrl.pathname.slice(0, shareIndex) || '/';
				const cachedSession = readCachedSignedInUser();
				const ownShortCode = cachedSession?.uid === userId
				  ? cachedSession.ownShortCode
				  : null;
				if (!navigator.onLine && !ownShortCode) {
				  setError('離線時找不到自己的帳本快取，請先恢復連線後再返回。');
				  return;
				}
				const normalizedRoot = rootPath.endsWith('/') ? rootPath : `${rootPath}/`;
				ownBookUrl.pathname = ownShortCode ? `${normalizedRoot}g/${ownShortCode}` : normalizedRoot;
				ownBookUrl.search = '';
				ownBookUrl.hash = '';
				window.location.assign(ownBookUrl.toString());
			  };

			  openConfirmModal(
				'返回自己的記帳簿',
				'確定要返回自己的記帳簿嗎？',
				onConfirm
			  );
			}, [
			  userId,
			  openConfirmModal,
			  closeConfirmModal,
			  setError,
			]);

		  // For a verified own-book bootstrap, an exact IndexedDB expenses query is
		  // sufficient to paint safely: the URL, cached uid, cached short code and
		  // queried collection must all agree.  The group metadata listener may be
		  // delayed by Safari's offline Auth restoration, but must not hold the
		  // user's already-cached own ledger behind the startup screen. Shared
		  // links never satisfy this condition and still require both snapshots.
		  const hasVerifiedOwnBookExpenses = Boolean(
			ownBookBootstrap
			&& ownBookBootstrap.uid === currentCollectionId
			&& ownBookBootstrap.ownShortCode === currentCollectionShortCode
			&& expensesSnapshotCollectionId === currentCollectionId
		  );
		  const isCurrentCollectionHydrated = Boolean(currentCollectionId)
			&& expensesSnapshotCollectionId === currentCollectionId
			&& (groupSnapshotCollectionId === currentCollectionId || hasVerifiedOwnBookExpenses);

		  if (!authReady || (currentCollectionId && !isCurrentCollectionHydrated)) {
            return (
                <div className="min-h-screen bg-gray-100 flex items-center justify-center">
                    <p className="text-lg text-primaryColor-600">應用程式啟動中...</p>
                </div>
            );
          }
          
          if (!userId || !auth) {
            // 這應該不會被觸發，因為在 onAuthStateChanged 內已確保 userId 存在 (匿名登入)
            return (
                <div className="min-h-screen bg-gray-100 flex items-center justify-center">
                    <p className="text-lg text-red-600">認證服務錯誤，無法啟動應用程式。</p>
                </div>
            );
          }
          const isOwner = userId === groupOwner;  // ✅ 只有 owner 才能管理共享/成員
          const currentListedBook = groupBooks.find(book => book.id === currentCollectionId);
          const canLeaveCurrentBook = !isGuest && !isOwner && currentListedBook?.role === 'member';
		  return (
            <div className="min-h-screen bg-gray-50 p-4 sm:p-8">
              <div className="max-w-4xl mx-auto">
                {/* 標題和主要操作按鈕 */}
				<header className="py-6 border-b border-gray-200">
				  <div className="flex items-start justify-between gap-4">
					{/* 左邊：標題與匯率資訊 */}
					<div className="flex flex-col gap-2 flex-1 min-w-0">
					  <div className="flex items-center gap-3">
						<div className="relative">
						  {!isGuest ? (
							<button
							  type="button"
							  onClick={() => {
								setToastMessage('');
								setIsCreatingGroupBook(false);
								setNewGroupBookName('');
								setIsGroupBookMenuOpen((open) => !open);
							  }}
							  aria-label="選擇或新增帳本"
							  aria-expanded={isGroupBookMenuOpen}
							  aria-controls="group-book-menu"
							  title="選擇或新增帳本"
							  className="rounded-lg p-1 text-primaryColor-700 hover:bg-primaryColor-50 focus:outline-none focus:ring-2 focus:ring-primaryColor-300"
							>
							  <Pencil className="h-10 w-10" />
							</button>
						  ) : (
							<Pencil className="w-10 h-10 text-primaryColor-700" aria-hidden="true" />
						  )}

						  {!isGuest && (
							<AnimatedPopover isOpen={isGroupBookMenuOpen} className="absolute left-0 top-full z-40 mt-2 w-72 rounded-xl border border-primaryColor-100 bg-white p-3 shadow-xl">
							  <label htmlFor="group-book-switcher" className="text-sm font-semibold text-gray-700">選擇帳本</label>
							  <select
								id="group-book-switcher"
								value={currentListedBook?.id || ''}
								onChange={(event) => {
								  switchGroupBook(event.target.value);
								  setToastMessage('');
								  setIsGroupBookMenuOpen(false);
								}}
								disabled={isGroupBooksLoading || isLoading}
								className="mt-1 min-h-11 w-full rounded-lg border border-gray-300 bg-white px-2 py-1.5 text-sm text-gray-800 focus:border-primaryColor-500 focus:outline-none focus:ring-2 focus:ring-primaryColor-200 disabled:cursor-not-allowed disabled:bg-gray-100"
							  >
								{!currentListedBook && <option value="" disabled>{isGroupBooksLoading ? '載入帳本中…' : '請選擇帳本'}</option>}
								{groupBooks.map((book) => (
								  <option key={book.id} value={book.id}>
									{book.name}（{book.role === 'owner' ? '擁有者' : '受邀'}）
								  </option>
								))}
							  </select>
							  <button
								type="button"
								onClick={() => setIsCreatingGroupBook((open) => !open)}
								className="mt-3 min-h-11 w-full rounded-lg border border-primaryColor-300 bg-white px-3 py-1.5 text-sm font-semibold text-primaryColor-700 hover:bg-primaryColor-50 focus:outline-none focus:ring-2 focus:ring-primaryColor-300"
							  >
								新增帳本
							  </button>
							  {isOwner && (
								<button
								  type="button"
								  onClick={() => {
									setIsGroupBookMenuOpen(false);
									deleteCurrentGroupBook();
								  }}
								  disabled={isLoading}
								  className="mt-2 min-h-11 w-full rounded-lg border border-red-300 bg-white px-3 py-1.5 text-sm font-semibold text-red-700 hover:bg-red-50 focus:outline-none focus:ring-2 focus:ring-red-200 disabled:cursor-not-allowed disabled:bg-gray-100"
								>
								  刪除目前帳本
								</button>
							  )}

                              {canLeaveCurrentBook && (
                                <button type="button" onClick={leaveCurrentGroupBook}
                                  disabled={isLoading || !isOnline}
                                  className="mt-2 min-h-11 w-full rounded-lg border border-red-300 bg-white px-3 py-1.5 text-sm font-semibold text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:bg-gray-100">
                                  退出目前帳本
                                </button>
                              )}
							  {isCreatingGroupBook && (
								<form onSubmit={createGroupBook} className="mt-3 flex flex-col gap-2 border-t border-primaryColor-100 pt-3">
								  <label htmlFor="new-group-book-name" className="text-sm font-semibold text-primaryColor-800">新帳本名稱</label>
								  <input
									id="new-group-book-name"
									name="newGroupBookName"
									type="text"
									value={newGroupBookName}
									onChange={(event) => setNewGroupBookName(event.target.value)}
									placeholder="例如：2026 日本旅行"
									maxLength={40}
									autoFocus
									className="min-h-11 rounded-lg border border-gray-300 bg-white px-3 text-sm focus:border-primaryColor-500 focus:outline-none focus:ring-2 focus:ring-primaryColor-200"
								  />
								  <div className="flex gap-2">
									<button type="submit" disabled={isLoading || !newGroupBookName.trim()} className="min-h-11 flex-1 rounded-lg bg-primaryColor-600 px-3 text-sm font-semibold text-white hover:bg-primaryColor-700 disabled:cursor-not-allowed disabled:bg-gray-400">建立</button>
									<button type="button" onClick={() => { setIsCreatingGroupBook(false); setNewGroupBookName(''); }} className="min-h-11 rounded-lg px-3 text-sm font-semibold text-gray-600 hover:bg-gray-100">取消</button>
								  </div>
								</form>
							  )}
							</AnimatedPopover>
						  )}
						</div>

						{isEditingGroupName && !isReadOnly ? (
						  <div className="flex flex-col sm:flex-row sm:items-center gap-2 flex-1">
							<input
							  type="text"
							  value={groupNameInput}
							  onChange={(e) => setGroupNameInput(e.target.value)}
							  onKeyDown={(e) => {
								if (e.key === 'Enter') {
								  e.preventDefault();
								  saveGroupName();
								} else if (e.key === 'Escape') {
								  e.preventDefault();
								  cancelEditGroupName();
								}
							  }}
							  className="w-full border-b border-primaryColor-500 bg-transparent text-2xl sm:text-3xl font-extrabold text-primaryColor-700 focus:outline-none focus:border-primaryColor-700"
							  autoFocus
							  maxLength={40}
							  placeholder="輸入這本分帳記帳簿名稱"
							/>

							{/* 按鈕在手機時會換到下一行 */}
							<div className="flex gap-2 justify-end sm:justify-start">
							  <button
								type="button"
								onClick={saveGroupName}
								disabled={isLoading || !groupNameInput.trim()}
								className={
								  "px-3 py-1 rounded-lg text-sm font-semibold text-white shadow-md " +
								  ((isLoading || !groupNameInput.trim())
									? "bg-gray-400 cursor-not-allowed"
									: "bg-primaryColor-600 hover:bg-primaryColor-700")
								}
							  >
								儲存
							  </button>
							  <button
								type="button"
								onClick={cancelEditGroupName}
								className="px-3 py-1 rounded-lg text-sm font-semibold text-gray-600 hover:bg-gray-100"
							  >
								取消
							  </button>
							</div>
						  </div>
						) : (
						  // 原本的顯示模式保持不變
						  <div className="flex flex-col">
							<h1
							  className={
								"text-3xl sm:text-4xl font-extrabold text-primaryColor-700 " +
								(isReadOnly ? "" : "cursor-text hover:underline decoration-dotted")
							  }
							  onClick={() => {
								if (!isReadOnly) {
								  startEditGroupName();
								}
							  }}
							  title={isReadOnly ? "" : "點擊以修改這本分帳記帳簿名稱"}
							>
							  {groupName || '分帳記帳簿'}
							</h1>
						  </div>
						)}
						  </div>

						  {lastExchangeUpdate && (
						<p className="text-xs text-gray-500">
						  匯率更新：{new Date(lastExchangeUpdate).toLocaleTimeString('zh-TW', {
							hour: '2-digit',
							minute: '2-digit',
							hour12: true,
						  })}
						  
						  
							{/* 顯示目前來源幣值的匯率 */}
							（{converterSourceCurrency}：
							  {liveExchangeRates?.[converterSourceCurrency]?.toFixed(4)}
							）
						</p>
					  )}
					</div>

					{/* 右上角：登出 / 返回自己的記帳簿 / 註冊登入 */}
					<div className="flex flex-col items-end gap-1">
					  {isGuest ? (
						// Guest Mode: Show Register/Login
						<button
						  onClick={() => setIsAuthModalOpen(true)}
						  className="mt-1 inline-flex items-center px-3 py-1.5 rounded-lg text-xs sm:text-sm font-semibold text-primaryColor-600 border border-primaryColor-300 bg-white hover:bg-primaryColor-50 transition"
						  title="註冊/登入以獲得完整功能"
						>
						  {/* 使用 LogOut 圖標並旋轉 180 度模擬登入箭頭 */}
						  <LogOut className="w-4 h-4 mr-1 transform rotate-180" /> 
						  <span className="inline">註冊/登入</span>
						</button>
					  ) : isViewingOwn ? (
						// Logged in, viewing own group: Show Logout
						<button
						  onClick={logout}
						  className="mt-1 inline-flex items-center px-3 py-1.5 rounded-lg text-xs sm:text-sm font-semibold text-red-600 border border-red-300 hover:bg-red-50 transition"
						  title="登出"
						>
						  <LogOut className="w-4 h-4 mr-1" />
						  <span className="inline">登出</span>
						</button>
					  ) : (
						// Logged in, viewing shared group: Show Return to Own
						<button
						  onClick={handleReturnToOwn}
						  className="mt-1 inline-flex items-center px-3 py-1.5 rounded-lg text-xs sm:text-sm font-semibold text-primaryColor-700 border border-primaryColor-300 hover:bg-primaryColor-50 transition"
						>
						  返回自己的記帳簿
						</button>
					  )}

						{/* 分享按鈕：移到登出下面 */}
						<button
						  type="button"
						  onClick={handleCopyShareLink}
						  disabled={isGuest || Boolean(sharingBookId && sharingBookId === currentCollectionId)}
						  className={
                            "mt-1 inline-flex items-center px-3 py-1.5 rounded-lg text-[11px] sm:text-xs font-semibold border bg-white transition " +
                            (isGuest ? "text-gray-400 border-gray-300 cursor-not-allowed" : "text-primaryColor-700 border-primaryColor-400 hover:bg-primaryColor-50")
                          }
						  title={isGuest ? "請登入後再分享" : "生成並複製這本記帳簿的分享連結"}
						>
						  <Share2 className="w-4 h-4 mr-1" />
						  {sharingBookId && sharingBookId === currentCollectionId ? '正在準備連結…' : '點擊複製連結'}
						</button>
					</div>
				  </div>
				</header>
                
				{/* ✨ MODIFIED: 頂部匯率換算器 - 放在 header 之後，功能按鈕之前 */}
				<div className="mt-4 p-4 bg-white rounded-xl shadow-lg border-b border-primaryColor-100 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
					
					{/* 1. 標籤與輸入組 */}
					<div className="flex items-center gap-2 flex-grow min-w-0"> 
						<span className="font-semibold text-gray-700 flex-shrink-0 text-sm"></span>
						{/* 來源幣別選擇框 (左邊) */}
						<select
							value={converterSourceCurrency}
							onChange={(e) => setConverterSourceCurrency(e.target.value)}
							className="block flex-shrink-0 w-auto border border-gray-300 rounded-lg shadow-sm p-2 text-sm focus:ring-primaryColor-500 focus:border-primaryColor-500 bg-white"
						>
							{CURRENCIES.map(code => (
								<option key={`source-${code}`} value={code}>{code}</option>
							))}
						</select>
						{/* 金額輸入框 - 保持寬度限制並移除 w-full */}
						<input
							type="number"
							value={converterAmount}
							onChange={(e) => setConverterAmount(e.target.value)}
							placeholder="金額"
							// ✨ 更改: w-auto max-w-[100px] 確保不會佔滿剩餘空間
							className="block w-auto max-w-[100px] border border-gray-300 rounded-lg shadow-sm p-2 text-sm focus:ring-primaryColor-500 focus:border-primaryColor-500"
						/>
					</div>
					
					{/* 2. 輸出結果 - 確保在最右邊，並在空間不足時換行 */}
					<div className="flex items-center space-x-1 flex-shrink-0 ml-auto sm:ml-0">
						<span className="text-gray-500 text-sm"></span>
						{/* 目標幣別選擇框 (右邊) */}
						<select
							value={converterTargetCurrency}
							onChange={(e) => setConverterTargetCurrency(e.target.value)}
							className="block flex-shrink-0 w-auto border border-gray-300 rounded-lg shadow-sm p-2 text-sm focus:ring-primaryColor-500 focus:border-primaryColor-500 bg-white font-bold"
						>
							{CURRENCIES.map(code => (
								<option key={`target-${code}`} value={code}>{code}</option>
							))}
						</select>
						<span className="text-xl font-bold text-primaryColor-600">
							{convertedAmount.toLocaleString('zh-TW')}
						</span>
					</div>
				</div>

                {/* 錯誤訊息提示 (App層級) */}
                {error && (
                    <div className="mt-4 p-3 bg-red-100 border border-red-400 text-red-700 rounded-lg">
                        <p className="font-semibold">錯誤提示:</p>
                        <p className="text-sm">{error}</p>
                    </div>
                )}

                {manualShareLink?.id === currentCollectionId && (
                  <div className="mt-4 rounded-lg border border-primaryColor-200 bg-white p-3 text-sm">
                    <label htmlFor="manual-share-link" className="font-medium text-gray-800">請長按分享連結複製</label>
                    <div className="mt-1 flex flex-wrap gap-2">
                      <input id="manual-share-link" type="url" readOnly value={manualShareLink.url}
                        onFocus={event => event.currentTarget.select()}
                        className="min-w-0 flex-1 rounded border border-gray-300 p-2 text-gray-800" />
                      <button type="button" onClick={() => copyBookLink(manualShareLink.id, manualShareLink.url)}
                        className="rounded border border-primaryColor-300 px-2 py-1 text-primaryColor-700">再試一次</button>
                      <button type="button" onClick={() => setManualShareLink(null)}
                        className="rounded px-2 py-1 text-gray-600">關閉</button>
                    </div>
                  </div>
                )}

                {/* NEW: 複製連結成功或失敗的訊息提示 (Toast 效果) - 保持全域，用於登入/登出/複製 */}
                <AnimatedToast message={copyMessage} />
                
                

				{isQuickActionsOpen && (
				  <button
					type="button"
					className="fixed inset-0 z-20 cursor-default"
					onClick={() => setIsQuickActionsOpen(false)}
					aria-label="關閉新增操作選單"
				  />
				)}
				<div className="fixed bottom-6 right-5 z-30 flex flex-col items-end gap-3 sm:bottom-8 sm:right-8">
				  {isQuickActionsOpen && (
					<div id="quick-actions-menu" className="flex flex-col items-end gap-3" role="menu" aria-label="新增操作">
					  <button
						type="button"
						onClick={() => { setIsQuickActionsOpen(false); startReceiptOcr(); }}
						className="flex items-center gap-3 rounded-full text-white transition hover:scale-105 focus:outline-none focus:ring-4 focus:ring-primaryColor-300"
						role="menuitem"
					  >
						<span className="rounded-lg bg-white px-3 py-2 text-sm font-semibold text-gray-700 shadow-lg">掃描收據</span>
						<span className="flex h-12 w-12 items-center justify-center rounded-full bg-primaryColor-500 shadow-2xl hover:bg-primaryColor-600">
						  <svg aria-hidden="true" className="h-6 w-6" {...IconProps} viewBox="0 0 24 24">
							<path d="M4 7h3l1.5-2h7L17 7h3a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Z" />
							<circle cx="12" cy="13" r="3.5" />
						  </svg>
						</span>
					  </button>
					  <button
						type="button"
						onClick={() => { setIsQuickActionsOpen(false); startAdd(); }}
						className="flex items-center gap-3 rounded-full text-white transition hover:scale-105 focus:outline-none focus:ring-4 focus:ring-primaryColor-300"
						role="menuitem"
					  >
						<span className="rounded-lg bg-white px-3 py-2 text-sm font-semibold text-gray-700 shadow-lg">手動新增</span>
						<span className="flex h-12 w-12 items-center justify-center rounded-full bg-primaryColor-500 shadow-2xl hover:bg-primaryColor-600"><Plus className="h-6 w-6" /></span>
					  </button>
					</div>
				  )}
				  <button
					type="button"
					onClick={() => setIsQuickActionsOpen((open) => !open)}
					disabled={isReadOnly}
					className={"flex h-14 w-14 items-center justify-center rounded-full text-white shadow-2xl transition hover:scale-105 focus:outline-none focus:ring-4 focus:ring-primaryColor-300 disabled:cursor-not-allowed disabled:bg-gray-400 " + (isReadOnly ? 'bg-gray-400' : 'bg-primaryColor-500 hover:bg-primaryColor-600')}
					aria-label={isReadOnly ? '唯讀模式下無法新增支出' : (isQuickActionsOpen ? '關閉新增操作選單' : '開啟新增操作選單')}
					aria-expanded={isQuickActionsOpen}
					aria-controls="quick-actions-menu"
					title={isReadOnly ? '唯讀模式下無法新增支出' : '新增支出'}
				  >
					{isQuickActionsOpen ? <X className="h-7 w-7" /> : <Plus className="h-7 w-7" />}
				  </button>
				</div>
                <input
                    ref={receiptOcrInputRef}
                    type="file"
                    id="receipt-ocr-image"
                    name="receipt-ocr-image"
                    accept="image/*"
                    className="sr-only"
                    onChange={handleReceiptImageSelected}
                />

                {/* 總結與列表 */}
                <BalanceSummary 
                    settlements={calculateSettlements} 
                    balances={calculateBalances} 
                    members={members} 
                    getDisplayName={getDisplayName} 
                    isReadOnly={isReadOnly}
                    settleMemberDebt={settleMemberDebt}
                    settlementDisabled={isSettling || isLoading || !isOnline || hasPendingExpenseWrites}
                    isSettling={isSettling}
                    pendingTaxRefundInTWD={pendingTaxRefundInTWD}
                    offlineSyncStatus={offlineSyncStatus}
                />
                {expenses.some((expense) => getExpenseLuggageId(expense)) && <button type="button" onClick={() => setIsLuggageItemsModalOpen(true)} className="mt-6 flex w-full items-center justify-between rounded-xl bg-white p-5 text-left shadow-lg transition hover:bg-gray-50" aria-label="查看行李箱商品"><span className="text-lg font-bold text-gray-800">🧳 行李箱商品</span><span className="text-sm font-medium text-primaryColor-700">查看</span></button>}
                <ExpenseList 
                    expenses={expenses} 
					luggage={luggage}
                    deleteExpense={deleteExpense} 
                    startEdit={startEdit} 
                    isLoading={isLoading} 
                    getDisplayName={getDisplayName} 
                    getPayerLabel={getPayerLabel}
                    formatTimestamp={formatTimestamp}
                    isReadOnly={isReadOnly}
                    clearAllExpenses={clearAllExpenses}
                    // ✨ 新增搜尋相關 props
                    searchKeyword={searchKeyword}
                    setSearchKeyword={setSearchKeyword}
                    onOpenRecycleBin={() => setIsRecycleBinModalOpen(true)}
                />

                {/* Modal 區塊 */}
                <ExpenseModal 
                    key={expenseModalState.isEditing && expenseModalState.editingExpense ? `edit-${expenseModalState.editingExpense.id}` : 'add-new'}
                    db={db}
                    auth={auth}
                    currentUserId={userId}
                    members={members}
                    expenses={expenses}
					luggage={luggage}
                    getInitialShares={getInitialShares}
                    state={expenseModalState}
                    onClose={closeExpenseModal}
                    getDisplayName={getDisplayName} 
                    isReadOnly={isReadOnly}
                    canManageMembers={isOwner}
                    onManageMembers={() => {
                      if (!isOwner) return;
                      setIsMemberModalOpen(true);
                      setError(null);
                    }}
                    onManageLuggage={() => {
                      if (!isReadOnly) setIsLuggageModalOpen(true);
                    }}
                    collectionId={currentCollectionId}
                    liveExchangeRates={liveExchangeRates}
					defaultCurrency={defaultCurrency}
					currentUserLabel={currentUserLabel}
                    isOnline={isOnline}
                    isReceiptScanning={isReceiptScanning}
                    setIsReceiptScanning={setIsReceiptScanning}
                    setReceiptScanStatus={setReceiptScanStatus}
                    receiptCancelRef={receiptCancelRef}
                    onExpenseSaved={({ queued, isEditing }) => setToastMessage(queued
                      ? `📥 ${isEditing ? '修改' : '新增'}已儲存於本機，恢復連線後會自動同步。`
                      : `✅ 支出${isEditing ? '修改' : '新增'}完成。`)}
                    onExpenseSaveFailed={(writeError) => setError(`支出同步失敗：${writeError.message}`)}
                />
                <MemberManagementModal 
                    db={db}
                    currentUserId={userId}
                    members={members}
                    customMembers={customMembers}
                    defaultSharesConfig={defaultSharesConfig}
                    isMemberModalOpen={isMemberModalOpen}
                    setIsMemberModalOpen={setIsMemberModalOpen}
                    saveMembers={saveMembers}
                    handleSaveDefaultShares={handleSaveDefaultShares}
                    handleDeleteMember={handleDeleteMember}
                    setIsLoading={setIsLoading}
                    isLoading={isLoading}
                    setError={setError}
                    getDisplayName={getDisplayName}
                    isReadOnly={isReadOnly}
					inviteEmail={inviteEmail}
					setInviteEmail={setInviteEmail}
					groupMembers={groupMembers}
					groupOwner={groupOwner}
					inviteUserByEmail={inviteUserByEmail}
					removeGroupMember={removeGroupMember}
                    setToastMessage={setToastMessage}
                    migrateMemberID={migrateMemberID} // <-- NEW: 傳入新的遷移函式
                />

				<AnimatedModalFrame isOpen={isRecycleBinModalOpen} onClose={() => setIsRecycleBinModalOpen(false)} ariaLabel="支出回收桶" contentClassName="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl bg-white shadow-2xl">
					  <div className="flex items-center justify-between border-b p-5"><div><h2 className="text-xl font-bold text-gray-800">♻️ 支出回收桶</h2><p className="mt-1 text-sm text-gray-500">項目會保留 30 天，之後自動永久清除。</p></div><button onClick={() => setIsRecycleBinModalOpen(false)} className="rounded-full p-1 text-gray-600 transition hover:scale-110 hover:bg-gray-100 focus:outline-none focus:ring-2 focus:ring-primaryColor-400" aria-label="關閉回收桶"><X className="h-6 w-6" /></button></div>
					  <div className="space-y-3 p-5">
						{sortedRecycleBinExpenses.length === 0 ? <p className="text-sm text-gray-500">回收桶目前是空的。</p> : sortedRecycleBinExpenses.map(record => {
						  const expense = record.expense || {};
						  const deletedDate = record.deletedAt?.toDate ? record.deletedAt.toDate() : (record.deletedAt ? new Date(record.deletedAt) : null);
						  return <div key={record.id} className={`recycle-bin-card rounded-lg border border-gray-200 p-3 ${pendingRecycleBinExpenseIds.has(record.id) ? 'recycle-bin-card--exiting' : ''}`}><p className="font-semibold text-gray-800">{expense.description || '未命名支出'}</p><p className="mt-1 text-sm text-gray-600">{expense.currency || DEFAULT_CURRENCY} {Math.round(expense.originalAmount ?? expense.amount ?? 0).toLocaleString('zh-TW')}</p>{deletedDate && <p className="mt-1 text-xs text-gray-500">刪除於：{deletedDate.toLocaleString('zh-TW')}</p>}<div className="mt-3 flex gap-3"><button onClick={() => restoreRecycleBinExpense(record)} disabled={isLoading || isReadOnly || pendingRecycleBinExpenseIds.has(record.id)} className="text-sm font-semibold text-primaryColor-700 disabled:text-gray-400">還原</button><button onClick={() => permanentlyDeleteRecycleBinExpense(record)} disabled={isLoading || isReadOnly || pendingRecycleBinExpenseIds.has(record.id)} className="text-sm font-semibold text-red-600 disabled:text-gray-400">永久刪除</button></div></div>;
						})}
					  </div>
				</AnimatedModalFrame>

                <AnimatedModalFrame isOpen={isLuggageModalOpen} onClose={() => setIsLuggageModalOpen(false)} ariaLabel="行李箱管理" contentClassName="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl bg-white shadow-2xl">
                      <div className="flex items-center justify-between border-b p-5"><h2 className="text-xl font-bold text-gray-800">🧳 行李箱管理</h2><button onClick={() => setIsLuggageModalOpen(false)} className="rounded-full p-2 text-gray-500 hover:bg-gray-100" aria-label="關閉行李箱管理">✕</button></div>
                      <div className="space-y-4 p-5">
                        <form onSubmit={saveLuggage} className="rounded-lg bg-primaryColor-50 p-3">
                          <label className="block text-sm font-medium text-gray-700">新增行李箱</label>
                          <input id="new-luggage-name" name="newLuggageName" value={newLuggageName} onChange={(e) => setNewLuggageName(e.target.value)} placeholder="例如：黑色 28 吋" className="mt-2 w-full rounded-lg border border-gray-300 p-2" disabled={isLoading} />
                          <select id="new-luggage-owner" name="newLuggageOwnerId" value={newLuggageOwnerId} onChange={(e) => setNewLuggageOwnerId(e.target.value)} className="mt-2 w-full rounded-lg border border-gray-300 bg-white p-2 text-sm" disabled={isLoading}><option value="">持有人（可不選）</option>{members.map((member) => <option key={member} value={member}>{getDisplayName(member)}</option>)}</select>
                          <button type="submit" disabled={isLoading} className="mt-2 rounded-lg bg-primaryColor-600 px-4 py-2 text-sm font-semibold text-white disabled:bg-gray-400">新增</button>
                        </form>
                        {luggage.length === 0 ? <p className="text-sm text-gray-500">尚未建立行李箱。建立後可在任何支出中指派。</p> : luggage.map((item) => <div key={item.id} className="rounded-lg border border-gray-200 p-3">
                          {editingLuggageId === item.id ? <div className="flex gap-2"><input aria-label={`修改 ${item.name} 的名稱`} name="editingLuggageName" value={editingLuggageName} onChange={(e) => setEditingLuggageName(e.target.value)} className="min-w-0 flex-1 rounded border border-gray-300 p-2" /><button onClick={() => renameLuggage(item)} className="rounded bg-primaryColor-600 px-3 text-sm font-semibold text-white">儲存</button><button onClick={() => setEditingLuggageId('')} className="px-2 text-sm">取消</button></div> : <div className="flex items-center justify-between gap-2"><div><p className="font-semibold text-gray-800">{item.name}</p>{item.ownerId && <p className="text-xs text-gray-500">持有人：{getDisplayName(item.ownerId)}</p>}</div><div className="flex gap-2"><button onClick={() => { setEditingLuggageId(item.id); setEditingLuggageName(item.name); }} className="text-sm text-primaryColor-700">改名</button><button onClick={() => requestDeleteLuggage(item)} className="text-sm text-red-600">刪除</button></div></div>}
                        </div>)}
                      </div>
                </AnimatedModalFrame>

                <AnimatedModalFrame isOpen={isLuggageItemsModalOpen} onClose={() => setIsLuggageItemsModalOpen(false)} ariaLabel="行李箱商品" contentClassName="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl bg-white shadow-2xl">
                  {(() => {
                    const grouped = groupTaxRefundExpensesByLuggage({ expenses, luggage });
                    const renderExpenses = (items) => items.length ? <ul className="mt-2 space-y-1 text-sm text-gray-600">{items.map((expense) => <li key={expense.id} className="rounded bg-gray-50 px-2 py-1">{expense.description}</li>)}</ul> : <p className="mt-2 text-sm text-gray-400">無</p>;
                    return <>
                      <div className="flex items-center justify-between border-b p-5"><h2 className="text-xl font-bold text-gray-800">🧳 行李箱商品</h2><button onClick={() => setIsLuggageItemsModalOpen(false)} className="rounded-full p-2 text-gray-500 hover:bg-gray-100" aria-label="關閉行李箱商品">✕</button></div>
                      <div className="space-y-4 p-5">
                        {grouped.byLuggage.map((item) => <section key={item.id} className="rounded-lg border border-gray-200 p-3"><h3 className="font-semibold text-gray-800">{item.name}</h3><div className="mt-3"><p className="text-sm font-semibold text-primaryColor-700">可退稅商品（{item.expenses.length}）</p>{renderExpenses(item.expenses)}</div><div className="mt-3 border-t pt-3"><p className="text-sm font-semibold text-gray-700">一般商品（{(item.regularExpenses || []).length}）</p>{renderExpenses(item.regularExpenses || [])}</div></section>)}
                        {(grouped.unassigned.length > 0 || grouped.unassignedRegular.length > 0) && <section className="rounded-lg border border-amber-200 bg-amber-50 p-3"><h3 className="font-semibold text-amber-900">未指定行李箱</h3><div className="mt-3"><p className="text-sm font-semibold text-amber-800">可退稅商品（{grouped.unassigned.length}）</p>{renderExpenses(grouped.unassigned)}</div><div className="mt-3 border-t border-amber-200 pt-3"><p className="text-sm font-semibold text-amber-800">一般商品（{grouped.unassignedRegular.length}）</p>{renderExpenses(grouped.unassignedRegular)}</div></section>}
                      </div>
                    </>;
                  })()}
                </AnimatedModalFrame>
                
                {/* 統一的確認提示 Modal */}
                <ConfirmationModal 
                    isOpen={confirmModalState.isOpen}
                    onClose={closeConfirmModal}
                    onConfirm={confirmModalState.onConfirm}
                    title={confirmModalState.title}
                    message={confirmModalState.message}
                    confirmText={confirmModalState.confirmText}
                    confirmColor={confirmModalState.confirmColor}
                />

                {/* NEW: 訪客模式下的註冊/登入 Modal */}
                {isGuest && (
                    <AuthModal 
                       auth={auth} 
                       db={db} 
                       setToastMessage={setToastMessage} 
                       isOpen={isAuthModalOpen} 
                       onClose={() => setIsAuthModalOpen(false)} 
                     />
                 )}

              {/* 全域收據辨識鎖定遮罩 (置頂於所有畫面與 Modal 之上，相機拍完返回即刻鎖定) */}
              {isReceiptScanning && (
                <div 
                  className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/75 backdrop-blur-xs p-4 select-none"
                  role="alertdialog"
                  aria-modal="true"
                  aria-label="收據辨識中"
                  data-testid="receipt-ocr-global-loading-overlay"
                  onClick={(e) => { e.preventDefault(); e.stopPropagation(); }}
                  onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
                  onTouchStart={(e) => { e.preventDefault(); e.stopPropagation(); }}
                >
                  <div className="bg-white rounded-2xl shadow-2xl p-6 max-w-xs w-full flex flex-col items-center text-center space-y-4 animate-in zoom-in-95 duration-200">
                    <div className="relative w-16 h-16 flex items-center justify-center">
                      <div className="absolute inset-0 rounded-full border-4 border-primaryColor-200 border-t-primaryColor-600 animate-spin" />
                      <span className="text-3xl animate-pulse">🧾</span>
                    </div>
                    <div className="space-y-1">
                      <h4 className="text-base font-bold text-gray-900">正在辨識收據…</h4>
                      <p className="text-xs text-primaryColor-700 font-medium">
                        {receiptScanStatus || 'AI 正在解析品項、金額與翻譯明細'}
                      </p>
                    </div>
                    <div className="rounded-lg bg-gray-50 border border-gray-100 p-2.5 w-full">
                      <p className="text-[11px] text-gray-500 leading-relaxed">
                        取消後可手動輸入；已送出的 AI 工作可能仍會在後端完成。
                      </p>
                    </div>
                    <button type="button" onClick={() => receiptCancelRef.current?.()} className="rounded-lg border px-4 py-2 text-sm">取消辨識</button>
                  </div>
                </div>
              )}

              </div>

              {/* Tailwind color class fix, 讓 primaryColor 類別一定出現在檔案中 */}
              <div className="text-primaryColor-500 bg-primaryColor-500 border-primaryColor-500 hidden"></div>
            </div>
          );
        };
        
        // --- 獨立的列表和總結組件 ---
        const ExpenseList = memo(({ expenses, luggage, deleteExpense, startEdit, isLoading, getDisplayName, getPayerLabel, formatTimestamp, isReadOnly, clearAllExpenses, searchKeyword, setSearchKeyword, onOpenRecycleBin }) => { // ✨ 接受搜尋相關 props
            const [previewImage, setPreviewImage] = useState(null);
            const [viewingItemsExpense, setViewingItemsExpense] = useState(null);
            const viewingItemsDiscountBreakdown = viewingItemsExpense && receiptDiscountBreakdown(viewingItemsExpense);
            // 切換金額顯示狀態：用 expenseId 記錄目前要顯示 TWD 的卡片
            const [showTwdExpenseIds, setShowTwdExpenseIds] = useState(() => new Set());
            const toggleAmountDisplay = (expenseId) => {
                setShowTwdExpenseIds(prev => {
                    const next = new Set(prev);
                    if (next.has(expenseId)) {
                        next.delete(expenseId);
                    } else {
                        next.add(expenseId);
                    }
                    return next;
                });
            };
            // ✨ NEW: 點擊「每人花費」卡片 → 切換只顯示該付款人的支出
            // null = 全部；否則存 displayName 或 SELF_PAYER_KEY
            const [filterPayer, setFilterPayer] = useState(null);
            const [filterCategory, setFilterCategory] = useState(null);
            const luggageById = useMemo(() => new Map(normalizeLuggageList(luggage).map((item) => [item.id, item.name])), [luggage]);
            const togglePayerFilter = (displayName) => {
                setFilterPayer(prev => (prev === displayName ? null : displayName));
            };
            const toggleCategoryFilter = (category) => {
                setFilterCategory(prev => toggleExpenseCategoryFilter(prev, category));
            };
            const sortedExpenses = useMemo(() => {
                // 1. Sort by timestamp
                const sorted = [...expenses].sort((a, b) => {
                    const timeA = a.timestamp ? a.timestamp.getTime() : 0;
                    const timeB = b.timestamp ? b.timestamp.getTime() : 0;
                    return timeB - timeA;
                });

                // 2. Filter by searchKeyword (case-insensitive on description, note, and items, with fuzzy and kana matching)
                const kw = searchKeyword.trim();
                const kwFiltered = kw
                    ? sorted.filter(exp => {
                        if (matchesSearchKeyword(exp.description, kw)) return true;
                        if (exp.note && matchesSearchKeyword(exp.note, kw)) return true;
                        if (Array.isArray(exp.items)) {
                            return exp.items.some(item =>
                                matchesSearchKeyword(item.name, kw) ||
                                matchesSearchKeyword(item.originalName, kw)
                            );
                        }
                        return false;
                    })
                    : sorted;

                // 3. Filter by category. Legacy records without a category are treated as 「其他」.
                const categoryFiltered = filterExpensesByCategory(kwFiltered, filterCategory);

                // 4. Filter by filterPayer (AND with searchKeyword and category)
                // 注意：歷史資料的 exp.payerName 可能是 userId 或 name 兩種形式混雜
                // 兩邊都用 getDisplayName normalize 後再比對，才不會誤過濾
                if (!filterPayer) return categoryFiltered;
                if (filterPayer === SELF_PAYER_KEY) {
                    return categoryFiltered.filter(exp => exp.payerName === SELF_PAYER_KEY);
                }
                // Per-person filter: include expenses where user paid out-of-pocket OR
                // it is a 各自付款 expense AND user has shares > 0.
                // (其他 expense — payer 不是 user，但他有份 — 不應該帶出來；
                //  user 只是「成本有分攤」，實際沒有先付)
                return categoryFiltered.filter(exp => {
                    // Case 1: user is the primary payer
                    if (getPayerLabel(exp.payerName) === filterPayer) return true;
                    // Case 1.5: user is one of the co-payers in exp.payers
                    if (exp.payers && typeof exp.payers === 'object') {
                        for (const [pId, pAmt] of Object.entries(exp.payers)) {
                            if (Number(pAmt) > 0 && getPayerLabel(pId) === filterPayer) return true;
                        }
                    }
                    // Case 2: 各自付款 + user has shares > 0
                    if (exp.payerName === SELF_PAYER_KEY) {
                        const shares = exp.shares || {};
                        for (const [uid, share] of Object.entries(shares)) {
                            if ((share || 0) > 0 && getPayerLabel(uid) === filterPayer) return true;
                        }
                    }
                    return false;
                });

            }, [expenses, searchKeyword, filterCategory, filterPayer, getPayerLabel]); // ✨ 依賴篩選條件 + getPayerLabel

            // 每人分攤金額會跟隨「所有支出」的分類篩選；搜尋與付款人篩選只影響清單。
            const spendingExpenses = useMemo(() => filterExpensesByCategory(expenses.filter(exp => !isSettlement(exp)), filterCategory), [expenses, filterCategory]);
            const memberSpending = useMemo(() => {
                const totals = {};
                for (const exp of spendingExpenses) {
                    const amountTwd = exp.amountInTWD || 0;
                    if (amountTwd <= 0) continue;
                    if (exp.customSplits && typeof exp.customSplits === 'object' && Object.keys(exp.customSplits).length > 0) {
                        const totalSplit = Object.values(exp.customSplits).reduce((s, v) => s + (Number(v) || 0), 0);
                        if (totalSplit > 0) {
                            for (const [uid, amt] of Object.entries(exp.customSplits)) {
                                if (Number(amt) <= 0) continue;
                                totals[uid] = (totals[uid] || 0) + amountTwd * (Number(amt) / totalSplit);
                            }
                            continue;
                        }
                    }
                    const shares = exp.shares || {};
                    const totalShares = Object.values(shares).reduce((s, n) => s + n, 0);
                    if (totalShares <= 0) continue;
                    for (const [uid, share] of Object.entries(shares)) {
                        if (share <= 0) continue;
                        totals[uid] = (totals[uid] || 0) + amountTwd * (share / totalShares);
                    }
                }
                return Object.entries(totals)
                    .map(([uid, amt]) => ({ userId: uid, amount: amt, displayName: getDisplayName(uid) }))
                    .sort((a, b) => b.amount - a.amount);
            }, [spendingExpenses, getDisplayName]);

            // 1 人以上才標註「最高花費者」皇冠
            const topSpenderId = memberSpending.length > 1 ? memberSpending[0]?.userId : null;
			const hasMultipleSplitMembers = memberSpending.length > 1;
            const totalSpending = memberSpending.reduce((s, m) => s + m.amount, 0);
            const selfPaidSummary = useMemo(() => {
                return spendingExpenses.reduce((summary, exp) => {
                    if (exp.payerName !== SELF_PAYER_KEY) return summary;
                    summary.count += 1;
                    summary.amount += exp.amountInTWD || 0;
                    return summary;
                }, { count: 0, amount: 0 });
            }, [spendingExpenses]);

            return (
              <div className="mt-8">
                {/* 1. 支出列表標題與清除按鈕 - 保持在同一行 */}
                <div className="flex justify-between items-center mb-4">
                  <h2 className="text-2xl font-bold text-gray-800 flex items-center flex-wrap">
                    <CircleDollarSign className="w-7 h-7 mr-3 text-primaryColor-500" />
                    所有支出 ({sortedExpenses.length}{filterPayer || filterCategory || searchKeyword ? ` / ${expenses.length}` : ''})
                  </h2>
                  
                  {/* 清除所有資料按鈕 */}
                  <button
                      onClick={clearAllExpenses}
                      disabled={isLoading || isReadOnly || expenses.length === 0}
                      className="px-3 py-1.5 text-sm rounded-lg text-white bg-red-500 hover:bg-red-600 transition hover:scale-105 transform shadow-md disabled:bg-gray-400 disabled:cursor-not-allowed flex items-center flex-shrink-0"
                      title={isReadOnly ? "唯讀模式下無法清除資料" : "清除此紀錄簿所有支出"}
                  >
                      <Trash2 className="w-4 h-4 mr-1" />
                      清除所有資料
                  </button>
                </div>
                
                {/* ✨ NEW: 搜尋欄位 - 獨立出來，在標題下方，清單上方 */}
                <div className="mb-4">
                    <div className="relative">
                      <input
                        type="text"
                        value={searchKeyword}
                        onChange={(e) => setSearchKeyword(e.target.value)}
                        placeholder="搜尋店家、品項或商品明細..." 
                        // 讓它保持全寬
                        className="w-full border border-gray-300 rounded-full h-10 py-2 pl-10 pr-4 text-sm focus:ring-primaryColor-500 focus:border-primaryColor-500 transition-all duration-300"
                        aria-label="搜尋支出"
                      />
                      <Search className="w-5 h-5 absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400 pointer-events-none" />
                    </div>
                    <div className="mt-3 flex flex-wrap items-center gap-2" aria-label="支出分類篩選">
                      <span className="mr-1 text-sm font-medium text-gray-600">分類：</span>
                      {EXPENSE_CATEGORY_OPTIONS.map(option => {
                        const isActive = filterCategory === option.value;
                        return (
                          <button
                            key={option.value}
                            type="button"
                            onClick={() => toggleCategoryFilter(option.value)}
                            aria-pressed={isActive}
                            aria-label={isActive ? `取消${option.label}篩選` : `篩選${option.label}支出`}
                            title={isActive ? `取消「${option.label}」篩選` : `只顯示「${option.label}」支出`}
                            className={`rounded-full border px-3 py-1.5 text-sm font-semibold transition-colors duration-150 active:scale-[0.98] focus:outline-none focus:ring-2 focus:ring-offset-1 ${isActive
                              ? 'border-primaryColor-600 bg-primaryColor-600 text-white shadow-sm focus:ring-primaryColor-500'
                              : 'border-gray-300 bg-white text-gray-700 hover:border-primaryColor-400 hover:bg-primaryColor-50 focus:ring-primaryColor-400'}`}
                          >
                            {option.label}
                          </button>
                        );
                      })}
                      <button type="button" onClick={onOpenRecycleBin} className="ml-auto inline-flex h-11 w-11 items-center justify-center text-primaryColor-700 transition hover:text-primaryColor-900 focus:outline-none focus:ring-2 focus:ring-primaryColor-400" aria-label="開啟支出回收桶" title="支出回收桶"><Trash2 className="h-5 w-5" /></button>
                    </div>
                </div>
                
                {/* 搜尋結果摘要：總金額與每人平均，排除結清轉帳。 */}
                {searchKeyword.trim() !== '' && sortedExpenses.length > 0 && (() => {
                    // 參與者去重計算，不把分帳權重或品項金額當作人數。
                    const searchSummary = getSearchSpendingSummary(sortedExpenses);
                    // 收集搜尋結果內獨立日期（YYYY-MM-DD），用於「晚/天」單位
                    const distinctDates = new Set();
                    for (const exp of sortedExpenses.filter(exp => !isSettlement(exp))) {
                        const ts = exp.timestamp;
                        const date = ts instanceof Date ? ts : (ts && typeof ts.toDate === 'function' ? ts.toDate() : null);
                        if (date) {
                            distinctDates.add(date.toISOString().slice(0, 10));
                        }
                    }
                    // 每人平均以實際參與人數計算，品項金額不當作份數。
                    const searchGroupShares = searchSummary.count;
                    const searchTotal = searchSummary.total;
                    const searchPerShare = searchSummary.average;
                    // 住宿關鍵字 → 「每晚每人」, 其他 → 「每天每人」
                    const isAccommodation = /住宿/.test(searchKeyword);
                    // 住宿：parse description 內 M/D 或 M/D-M/D 字串（例「札幌住宿9/17-9/20」= 4 晚）
                    // 其他：依 independent 日期數
                    let dayCount;
                    if (isAccommodation) {
                        const dayStrings = new Set();
                        const dateRangeRegex = /(\d{1,2})\/(\d{1,2})(?:\s*[-至~]\s*(\d{1,2})\/(\d{1,2}))?/g;
                        let pm;
                        for (const exp of sortedExpenses) {
                            const desc = (exp.description || '');
                            dateRangeRegex.lastIndex = 0;
                            while ((pm = dateRangeRegex.exec(desc)) !== null) {
                                const sm = parseInt(pm[1], 10);
                                const sd = parseInt(pm[2], 10);
                                if (pm[3] && pm[4]) {
                                    const em = parseInt(pm[3], 10);
                                    const ed = parseInt(pm[4], 10);
                                    if (sm === em && ed >= sd) {
                                        for (let d = sd; d <= ed; d++) dayStrings.add(`${sm}/${d}`);
                                    } else {
                                        dayStrings.add(`${sm}/${sd}`);
                                        if (em && ed) dayStrings.add(`${em}/${ed}`);
                                    }
                                } else {
                                    dayStrings.add(`${sm}/${sd}`);
                                }
                            }
                        }
                        // fallback: 如果完全沒 parse 到日期字串、還是依筆數
                        dayCount = dayStrings.size > 0 ? dayStrings.size : sortedExpenses.length;
                    } else {
                        dayCount = distinctDates.size;
                    }
                    // 每晚/每人 = 每份 / 天數（每份已經除過 groupShares，這裡不再重複）
                    // 例：住宿 9 筆 groupShares=3 → 17336 / 9 = 1926
                    const searchPerDay = searchGroupShares > 0 && dayCount > 0
                        ? searchPerShare / dayCount
                        : null;
                    return (
                        <div className="mb-4 p-3 sm:p-4 bg-gradient-to-r from-primaryColor-50 via-white to-white border border-primaryColor-200 rounded-xl shadow-sm">
                            <div className="flex items-center mb-2">
                                <Search className="w-4 h-4 mr-1.5 text-primaryColor-600" />
                                <h3 className="text-sm font-semibold text-gray-700">
                                    搜尋「{searchKeyword}」結果摘要
                                </h3>
                            </div>
                            <div className="flex items-baseline flex-wrap gap-x-3 gap-y-1 pl-1">
                                <p className="text-sm text-gray-700">
                                    總計 <span className="text-xl font-bold text-primaryColor-700 ml-1">TWD {searchTotal.toFixed(0)}</span>
                                </p>
                                {searchGroupShares > 0 ? (
                                    <>
                                        <p className="text-sm text-gray-700">
                                            ・每人 <span className="text-lg font-bold text-primaryColor-600 ml-1">TWD {searchPerShare.toFixed(0)}</span>
                                        </p>
                                        {isAccommodation && searchPerDay !== null && (
                                            <p className="text-sm text-gray-700">
                                                ・每晚平均 <span className="text-lg font-bold text-primaryColor-600 ml-1">TWD {searchPerDay.toFixed(0)}</span>
                                            </p>
                                        )}
                                    </>
                                ) : (
                                    <p className="text-xs text-gray-500">・搜尋結果內無有效份額</p>
                                )}
                            </div>
                        </div>
                    );
                })()}

                {/* ✨ NEW: 每人花費金額摘要 - 搜尋欄下方，與「結餘總結」計算一致 */}
                {(memberSpending.length > 0 || selfPaidSummary.count > 0) && (
                    <div className="mb-5 p-4 sm:p-5 bg-gradient-to-br from-white via-white to-primaryColor-50/60 rounded-2xl border border-gray-100 shadow-sm">
                        <div className="mb-3">
                            <h3 className="text-sm font-semibold text-gray-700 flex items-center">
                                <Wallet className="w-4 h-4 mr-1.5 text-primaryColor-600" />
                                每人花費金額
                            </h3>
                        </div>
                        <div className="mb-3 flex items-center rounded-xl border border-primaryColor-100 bg-primaryColor-50/70 p-3">
                            <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full bg-primaryColor-600 text-sm font-bold text-white">總</div>
                            <div className="ml-3 min-w-0 flex-1">
                                <p className="text-sm font-medium text-primaryColor-800">總金額</p>
                                <p className="text-lg font-bold leading-tight text-primaryColor-700">
                                    TWD {totalSpending.toFixed(0)}
                                </p>
                            </div>
                        </div>
						{hasMultipleSplitMembers && (
						<div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                            {memberSpending.map((m) => {
                                const isTop = m.userId === topSpenderId;
                                const isActive = filterPayer === m.displayName;
                                const trimmedName = (m.displayName || '').trim();
                                const initial = trimmedName ? trimmedName.charAt(trimmedName.length - 1).toUpperCase() : '?';
                                return (
                                    <div
                                        key={m.userId}
                                        role="button"
                                        tabIndex={0}
                                        onClick={() => togglePayerFilter(m.displayName)}
                                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); togglePayerFilter(m.displayName); } }}
                                        aria-pressed={isActive}
                                        title={isActive ? `取消「${m.displayName}」篩選` : `只顯示付款人為「${m.displayName}」的支出`}
                                        className={`relative flex items-center p-3 rounded-xl cursor-pointer transition-all duration-200 ${
                                            isActive
                                                ? 'bg-gradient-to-r from-primaryColor-100 to-white border-2 border-primaryColor-500 shadow-md ring-2 ring-primaryColor-300'
                                                : isTop
                                                    ? 'bg-gradient-to-r from-primaryColor-50 to-white border-2 border-primaryColor-400 shadow-sm hover:shadow-md'
                                                    : 'bg-gray-50 border border-gray-100 hover:bg-gray-100 hover:border-gray-200'
                                        }`}
                                    >
                                        <div className={`w-10 h-10 rounded-full flex items-center justify-center font-bold text-white flex-shrink-0 text-sm ${
                                            isActive || isTop ? 'bg-primaryColor-600' : 'bg-gray-400'
                                        }`}>
                                            {initial}
                                        </div>
                                        <div className="ml-3 min-w-0 flex-1">
                                            <p className={`text-sm font-medium truncate flex items-center ${isActive || isTop ? 'text-primaryColor-800' : 'text-gray-700'}`}>
                                                <span className="truncate">{m.displayName}</span>
                                                {isTop && <Crown className="w-3.5 h-3.5 ml-1 text-amber-500 flex-shrink-0" />}
                                            </p>
                                            <p className={`text-lg font-bold leading-tight ${isActive || isTop ? 'text-primaryColor-700' : 'text-gray-800'}`}>
                                                TWD {m.amount.toFixed(0)}
                                            </p>
                                        </div>
                                        {isActive && (
                                            <span className="absolute top-1.5 right-1.5 text-[10px] px-1.5 py-0.5 rounded-full bg-primaryColor-600 text-white font-medium">
                                                篩選中
                                            </span>
                                        )}
                                    </div>
                                );
                            })}
                            {selfPaidSummary.count > 0 && (() => {
                                const isActive = filterPayer === SELF_PAYER_KEY;
                                return (
                                    <div
                                        role="button"
                                        tabIndex={0}
                                        onClick={() => togglePayerFilter(SELF_PAYER_KEY)}
                                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); togglePayerFilter(SELF_PAYER_KEY); } }}
                                        aria-pressed={isActive}
                                        title={isActive ? '取消「各自付款」篩選' : '只顯示各自付款的支出'}
                                        className={`relative flex items-center p-3 rounded-xl cursor-pointer transition-all duration-200 ${
                                            isActive
                                                ? 'bg-gradient-to-r from-gray-100 to-white border-2 border-gray-500 shadow-md ring-2 ring-gray-300'
                                                : 'bg-gray-50 border border-gray-200 hover:bg-gray-100 hover:border-gray-300'
                                        }`}
                                    >
                                        <div className="w-10 h-10 rounded-full flex items-center justify-center font-bold text-white flex-shrink-0 text-sm bg-gray-500">
                                            各自
                                        </div>
                                        <div className="ml-3 min-w-0 flex-1">
                                            <p className="text-sm font-medium text-gray-700">各自付款</p>
                                            <p className="text-lg font-bold leading-tight text-gray-800">TWD {selfPaidSummary.amount.toFixed(0)}</p>
                                            <p className="text-xs text-gray-500">{selfPaidSummary.count} 筆 · 不計入結餘總結</p>
                                        </div>
                                        {isActive && (
                                            <span className="absolute top-1.5 right-1.5 text-[10px] px-1.5 py-0.5 rounded-full bg-gray-600 text-white font-medium">
                                                篩選中
                                            </span>
                                        )}
                                    </div>
                                );
                            })()}
						</div>
						)}
                    </div>
                )}
                
                {sortedExpenses.length === 0 ? (
                  <p className="text-gray-500 italic p-4 bg-white rounded-xl shadow-inner">
                    {filterPayer && searchKeyword.trim()
                      ? filterPayer === SELF_PAYER_KEY
                        ? `找不到任何符合「${searchKeyword}」的支出或商品記錄。`
                        : `找不到任何付款人為「${filterPayer}」且符合「${searchKeyword}」的支出或商品記錄。`
                      : filterPayer
                        ? filterPayer === SELF_PAYER_KEY
                          ? '目前沒有任何支出記錄。'
                          : `「${filterPayer}」目前沒有任何支出記錄。`
                        : filterCategory
                          ? `目前沒有任何「${EXPENSE_CATEGORY_OPTIONS.find(option => option.value === filterCategory)?.label}」支出記錄。`
                        : searchKeyword.trim()
                          ? `找不到任何符合「${searchKeyword}」的支出或商品記錄。`
                          : '目前沒有任何支出記錄。'}
                  </p>
                ) : (
                  <div className="space-y-4">
                    {sortedExpenses.map((exp) => {
                      const totalShares = Object.values(exp.shares).reduce((sum, s) => sum + s, 0);
                      const sharesDetail = Object.entries(exp.shares)
                        .filter(([, share]) => share > 0)
                        .map(([name, share]) => `${getDisplayName(name)} (${share}份)`)
                        .join(', ');
                      const expenseImageSrc = exp.imageUrl || exp.imageDataUrl || '';
                      const luggageName = luggageById.get(getExpenseLuggageId(exp));

                      const isTwd = exp.currency === DEFAULT_CURRENCY;
                      const isShowingTwd = showTwdExpenseIds.has(exp.id);
                      const discountBreakdown = receiptDiscountBreakdown(exp);
                      const displayAmount = isShowingTwd
                        ? `${DEFAULT_CURRENCY} ${exp.amountInTWD.toFixed(0)}`
                        : discountBreakdown
                          ? `${exp.currency} ${discountBreakdown.paidAmount.toLocaleString('zh-TW', { maximumFractionDigits: 2 })}`
                          : `${exp.currency} ${Math.round(exp.originalAmount).toFixed(0)}`;
                      const canToggle = !isTwd;
                      const kw = searchKeyword.trim();
                      const matchingItems = kw && Array.isArray(exp.items)
                        ? exp.items.filter(item =>
                            matchesSearchKeyword(item.name, kw) ||
                            matchesSearchKeyword(item.originalName, kw)
                          )
                        : [];

                      return (
                        <SwipeDeleteRow
                          key={exp.id}
                          label={`左滑移至回收桶：${exp.description}`}
                          disabled={isLoading || isReadOnly}
                          onDelete={() => deleteExpense(exp)}
                        >
                        <div className="bg-white p-4 rounded-xl shadow-lg border-l-4 border-primaryColor-400 transition duration-150 hover:shadow-xl">
                          <div className="flex gap-3 justify-between items-start">
                            <div className="min-w-0 flex-grow">
                              <p className="font-semibold text-lg text-gray-800">{exp.description}</p>
                              <AgentExpenseBadge expense={exp} />
                              {matchingItems.length > 0 && (
                                <div className="mt-1 mb-1.5 flex flex-wrap gap-1.5" aria-label="符合搜尋的商品明細">
                                  {matchingItems.map((item, mIdx) => (
                                    <span
                                      key={mIdx}
                                      className="inline-flex items-center gap-1 rounded-md bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-800 border border-amber-200/80 shadow-2xs"
                                    >
                                      <span className="text-amber-600 font-bold">🔍</span>
                                      <span>{item.name || item.originalName}</span>
                                      <span className="text-amber-700 font-semibold">{exp.currency} {Number(item.amount || 0).toLocaleString('zh-TW')}</span>
                                      {Number(item.quantity) > 1 && <span className="text-amber-600 text-[10px]">×{item.quantity}</span>}
                                    </span>
                                  ))}
                                </div>
                              )}
                              <ReceiptDiscountDetails breakdown={discountBreakdown} currency={exp.currency} showPaid={isShowingTwd} />
                              <p
                                className={`text-3xl font-extrabold text-primaryColor-600 my-1 ${canToggle ? 'cursor-pointer select-none hover:underline' : ''}`}
                                onClick={canToggle ? () => toggleAmountDisplay(exp.id) : undefined}
                                role={canToggle ? 'button' : undefined}
                                tabIndex={canToggle ? 0 : undefined}
                                onKeyDown={canToggle ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleAmountDisplay(exp.id); } } : undefined}
                                title={canToggle ? (isShowingTwd ? '點擊換回原幣' : '點擊切換為台幣') : undefined}
                                aria-label={canToggle ? (isShowingTwd ? `切換回 ${exp.currency} 顯示` : `切換為台幣顯示`) : undefined}
                              >
                                  {discountBreakdown && !isShowingTwd && <span className="text-sm mr-1.5">實付</span>}
                                  {displayAmount}
                              </p>
                              <p className="text-sm text-gray-600">
                                <span className="font-medium text-primaryColor-700">付款人:</span>{' '}
                                {exp.payers && typeof exp.payers === 'object' && Object.keys(exp.payers).length > 0 ? (
                                  <span>
                                    <span className="inline-flex items-center rounded-md bg-blue-50 px-1.5 py-0.5 text-xs font-semibold text-blue-700 mr-1.5">
                                      共同付款
                                    </span>
                                    {Object.entries(exp.payers)
                                      .filter(([, amt]) => Number(amt) > 0)
                                      .map(([pId, amt]) => `${getDisplayName(pId)} ${exp.currency} ${Math.round(amt).toLocaleString('zh-TW')}`)
                                      .join('、')}
                                  </span>
                                ) : (
                                  getPayerLabel(exp.payerName)
                                )}
                                {exp.payerName === SELF_PAYER_KEY && (
                                  <span className="ml-2 inline-flex items-center rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-600">不計入結餘總結</span>
                                )}
                              </p>
                              {luggageName && <p className="mt-1 text-xs text-gray-600"><span className="inline-flex items-center rounded-full bg-amber-50 px-2 py-0.5 font-medium text-amber-800">🧳 {luggageName}</span></p>}
                              {exp.taxRefund?.eligible && (
                                <p className="mt-1 text-xs text-primaryColor-700">
                                  <span className={`inline-flex items-center rounded-full px-2 py-0.5 font-medium ${exp.taxRefund.status === 'received' ? 'bg-green-100 text-green-700' : 'bg-primaryColor-50 text-primaryColor-700'}`}>
                                    {exp.taxRefund.status === 'received' ? '退稅已收到' : '待收退稅'}
                                  </span>
                                  <span className="ml-2">{exp.currency} {(Number(exp.taxRefund.estimatedAmount) || 0).toLocaleString('zh-TW', { maximumFractionDigits: 2 })}</span>
                                </p>
                              )}
                              <p className="text-xs text-gray-500 mt-1">
                                <span className="font-medium">分帳:</span>{' '}
                                {exp.customSplits && typeof exp.customSplits === 'object' && Object.keys(exp.customSplits).length > 0 ? (
                                  <span>
                                    <span className="inline-flex items-center rounded-md bg-purple-50 px-1.5 py-0.5 text-xs font-semibold text-purple-700 mr-1.5">
                                      依品項分配
                                    </span>
                                    {Object.entries(exp.customSplits)
                                      .filter(([, amt]) => Number(amt) > 0)
                                      .map(([pId, amt]) => `${getDisplayName(pId)} (${exp.currency} ${Math.round(amt).toLocaleString('zh-TW')})`)
                                      .join('、')}
                                  </span>
                                ) : (
                                  `${sharesDetail || '無人分帳'} (總份數: ${totalShares})`
                                )}
                              </p>
                              <p className="text-xs text-gray-400 mt-1">
                                <span className="font-medium">時間:</span> {formatTimestamp(exp.timestamp)}
                              </p>
                              {((Array.isArray(exp.items) && exp.items.length > 0) || discountBreakdown) && (
                                <div className="mt-2">
                                  <button
                                    type="button"
                                    onClick={() => setViewingItemsExpense(exp)}
                                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold text-primaryColor-700 bg-primaryColor-50 hover:bg-primaryColor-100 border border-primaryColor-200 transition shadow-xs cursor-pointer"
                                  >
                                    🧾 查看明細{exp.items?.length > 0 && ` (${exp.items.length} 項)`}
                                  </button>
                                </div>
                              )}
                            </div>
                            <div className={`flex flex-col items-end space-y-2 flex-shrink-0 ${isReadOnly ? 'opacity-50' : ''}`}>
                              <div className="flex space-x-2">
                                <button
                                  onClick={() => startEdit(exp)}
                                  className="p-2 text-blue-500 bg-white hover:bg-blue-50 rounded-full transition duration-150 hover:scale-110 transform border border-transparent hover:border-blue-300 shadow-md disabled:cursor-not-allowed"
                                  aria-label="編輯支出"
                                  disabled={isReadOnly}
                                  title={isReadOnly ? "唯讀模式下無法編輯" : "編輯支出"}
                                >
                                  <Pencil className="w-5 h-5" />
                                </button>
                              </div>
                              {expenseImageSrc && (
                                <button
                                  type="button"
                                  onClick={() => setPreviewImage({ url: expenseImageSrc, title: exp.description })}
                                  className="rounded-lg focus:outline-none focus:ring-2 focus:ring-primaryColor-500"
                                  aria-label={`查看 ${exp.description} 的圖片`}
                                >
                                  <img
                                    src={expenseImageSrc}
                                    alt={`${exp.description} 的支出圖片`}
                                    className="h-20 w-20 rounded-lg object-cover border border-gray-200 shadow-sm"
                                    loading="lazy"
                                  />
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                        </SwipeDeleteRow>
                      );
                    })}
                  </div>
                )}
                {previewImage && (
                  <div className="fixed inset-0 bg-gray-900 bg-opacity-80 z-50 flex items-center justify-center p-4" onClick={() => setPreviewImage(null)}>
                    <div className="relative max-w-4xl max-h-[90vh]" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        onClick={() => setPreviewImage(null)}
                        className="absolute -top-3 -right-3 bg-white rounded-full p-2 text-gray-700 hover:text-gray-900 shadow-lg"
                        aria-label="關閉圖片預覽"
                      >
                        <X className="w-5 h-5" />
                      </button>
                      <img
                        src={previewImage.url}
                        alt={previewImage.title || '支出圖片'}
                        className="max-h-[90vh] max-w-full rounded-xl object-contain bg-white shadow-2xl"
                      />
                    </div>
                  </div>
                )}
                {viewingItemsExpense && (
                  <div
                    className="fixed inset-0 bg-gray-900 bg-opacity-70 z-50 flex items-center justify-center p-4 force-gpu"
                    onClick={() => setViewingItemsExpense(null)}
                  >
                    <div
                      className="bg-white rounded-2xl max-w-md w-full p-5 shadow-2xl space-y-4 max-h-[85vh] flex flex-col relative"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div className="flex justify-between items-start border-b pb-3">
                        <div className="min-w-0 pr-2">
                          <h3 className="text-lg font-bold text-gray-800 flex items-center gap-1.5 truncate">
                            <span>🧾</span> {viewingItemsExpense.description} 明細
                          </h3>
                          <AgentExpenseBadge expense={viewingItemsExpense} />
                          <p className="text-xs text-gray-500 mt-1">
                            {!viewingItemsDiscountBreakdown && (
                              <>總金額：<span className="font-bold text-primaryColor-600 text-sm">{viewingItemsExpense.currency} {Number(viewingItemsExpense.originalAmount).toLocaleString('zh-TW')}</span></>
                            )}
                            <span className="ml-2 text-gray-400">（共 {viewingItemsExpense.items?.length || 0} 項）</span>
                          </p>
                          <ReceiptDiscountDetails
                            breakdown={viewingItemsDiscountBreakdown} currency={viewingItemsExpense.currency}
                          />
                        </div>
                        <button
                          type="button"
                          onClick={() => setViewingItemsExpense(null)}
                          className="p-1 rounded-full text-gray-400 hover:text-gray-600 hover:bg-gray-100 transition"
                          aria-label="關閉明細"
                        >
                          <X className="w-5 h-5" />
                        </button>
                      </div>

                      <div className="overflow-y-auto space-y-2 flex-grow pr-1">
                        {viewingItemsExpense.items?.map((item, idx) => (
                          <div
                            key={idx}
                            className="flex justify-between items-center p-2.5 rounded-xl bg-gray-50 border border-gray-100 hover:bg-gray-100 transition"
                          >
                            <div className="min-w-0 flex-grow pr-3">
                              <div className="text-sm font-semibold text-gray-800">
                                {item.name}
                                {item.quantity > 1 && (
                                  <span className="ml-1.5 text-xs text-primaryColor-600 font-bold bg-primaryColor-50 px-1.5 py-0.5 rounded border border-primaryColor-200">
                                    x{item.quantity}
                                  </span>
                                )}
                              </div>
                              {item.originalName && item.originalName !== item.name && (
                                <div className="text-xs text-gray-400 truncate mt-0.5">
                                  原文：{item.originalName}
                                </div>
                              )}
                              <ItemDiscountDetails item={item} currency={viewingItemsExpense.currency} />
                            </div>
                            <div className="text-sm font-bold text-gray-700 flex-shrink-0">
                              {item.discounts?.length ? '實付 ' : ''} {viewingItemsExpense.currency} {Number(item.amount).toLocaleString('zh-TW')}
                            </div>
                          </div>
                        ))}
                      </div>

                      <div className="pt-2 border-t flex justify-end">
                        <button
                          type="button"
                          onClick={() => setViewingItemsExpense(null)}
                          className="px-5 py-2 bg-primaryColor-600 hover:bg-primaryColor-700 text-white rounded-xl text-sm font-semibold shadow transition"
                        >
                          關閉
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
        });

        const BalanceSummary = memo(({ settlements, getDisplayName, isReadOnly, settleMemberDebt, pendingTaxRefundInTWD, offlineSyncStatus, settlementDisabled, isSettling }) => {
            return (
              <div className="mt-8 p-6 bg-white rounded-xl shadow-2xl">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                  <h2 className="flex items-center text-2xl font-bold text-gray-800">
                    <Users className="mr-3 h-7 w-7 text-primaryColor-500" />
                    結餘總結
                  </h2>
                  <div
                    role="status"
                    aria-live="polite"
                    className={`inline-flex items-center rounded-full px-3 py-1.5 text-xs font-semibold ${offlineSyncStatus.kind === 'offline'
                      ? 'bg-amber-100 text-amber-800'
                      : offlineSyncStatus.kind === 'syncing'
                        ? 'bg-blue-100 text-blue-800'
                        : 'bg-emerald-100 text-emerald-800'}`}
                    title={offlineSyncStatus.kind === 'synced' ? 'Firestore 已完成目前支出的同步' : offlineSyncStatus.label}
                  >
                    <span className="mr-1.5" aria-hidden="true">{offlineSyncStatus.kind === 'offline' ? '⚠️' : offlineSyncStatus.kind === 'syncing' ? '↻' : '✓'}</span>
                    {offlineSyncStatus.label}
                  </div>
                </div>
                {pendingTaxRefundInTWD > 0 && (
                  <div className="mb-4 rounded-xl border border-primaryColor-100 bg-primaryColor-50 p-4">
                    <p className="text-sm font-medium text-primaryColor-700">待收退稅預估總額</p>
                    <p className="mt-1 text-2xl font-extrabold text-primaryColor-700">TWD {pendingTaxRefundInTWD.toLocaleString('zh-TW', { maximumFractionDigits: 0 })}</p>
                  </div>
                )}

                {settlements.length === 0 ? (
                    <p className="text-lg font-medium text-green-600 p-3 bg-green-50 rounded-lg">🎉 所有帳目已結清！</p>
                ) : (
                    <div className="space-y-4">
                        {settlements.map((settlement, index) => {
                            const canSettle = !isReadOnly; 

                            return (
                                <div 
                                    key={index} 
                                    className="bg-yellow-50 p-4 rounded-xl shadow-md border-l-4 border-yellow-400 flex justify-between items-center transition duration-150" 
                                >
                                    <div className="flex items-center">
                                        <span className="font-bold text-yellow-800 text-xl mr-3">💸</span>
                                        <div className="text-gray-800">
                                            <p className="text-lg">
                                                <span className="font-bold text-red-600">{getDisplayName(settlement.from)}</span>
                                                <span className="mx-0 text-gray-500">應付給</span>
                                                <span className="font-bold text-green-600">{getDisplayName(settlement.to)}</span>
                                            </p>
                                            <p className="text-3xl font-extrabold text-yellow-700 mt-1">
                                                TWD {settlement.amount.toFixed(0)}
                                            </p>
                                        </div>
                                    </div>
                                    
                                    {canSettle && (
                                        <button
                                            onClick={() => settleMemberDebt(settlement.from, settlement.amount, settlement.to)} 
                                            disabled={settlementDisabled}
                                            className="px-3 py-1 text-sm rounded-lg text-white transition hover:scale-105 transform shadow-md flex items-center bg-green-500 hover:bg-green-600 disabled:opacity-50 disabled:cursor-not-allowed"
                                            title="新增一筆結清支出記錄"
                                        >
                                            <CircleCheck className="w-4 h-4 mr-1" />
                                            {isSettling ? '結清處理中…' : '結清'}
                                        </button>
                                    )}
                                    {isReadOnly && (
                                         <span className="text-sm text-gray-500 italic">僅成員可操作</span>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                )}
              </div>
            );
        });
        


export default App;
