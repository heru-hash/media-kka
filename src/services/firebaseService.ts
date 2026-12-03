import { initializeApp, getApps, deleteApp, FirebaseApp } from "firebase/app";
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged,
  Auth,
  User as FirebaseAuthUser,
} from "firebase/auth";
import {
  getFirestore,
  collection,
  getDocs,
  getDoc,
  getDocFromServer,
  doc,
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  query,
  where,
  Firestore,
} from "firebase/firestore";
import defaultAppletConfig from "../../firebase-applet-config.json";
import { DEFAULT_QUESTIONS, DEFAULT_USERS } from "../data/defaultData";
import { ExamQuestion, FirebaseConfig, StudentSubmission, UserAccount, UserRole } from "../types";

export enum OperationType {
  CREATE = "create",
  UPDATE = "update",
  DELETE = "delete",
  LIST = "list",
  GET = "get",
  WRITE = "write",
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

const STORAGE_KEYS = {
  FIREBASE_CFG: "kka_aphpi_firebase_config_v2",
  USERS: "kka_aphpi_users_v3",
  QUESTIONS: "kka_aphpi_questions_v3",
  SUBMISSIONS: "kka_aphpi_submissions_v2",
  SUBMISSION_TOMBSTONES: "kka_aphpi_sub_tombstones_v1",
};

interface SubmissionTombstones {
  deletedIds: Record<string, string>;
  resetAllAt?: string;
  classResetAt: Record<string, string>;
}

function readSubmissionTombstones(): SubmissionTombstones {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.SUBMISSION_TOMBSTONES);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SubmissionTombstones>;
      return {
        deletedIds: parsed.deletedIds && typeof parsed.deletedIds === "object" ? parsed.deletedIds : {},
        resetAllAt: typeof parsed.resetAllAt === "string" ? parsed.resetAllAt : undefined,
        classResetAt: parsed.classResetAt && typeof parsed.classResetAt === "object" ? parsed.classResetAt : {},
      };
    }
  } catch {
    // ignore
  }
  return { deletedIds: {}, classResetAt: {} };
}

function writeSubmissionTombstones(t: SubmissionTombstones): void {
  try {
    localStorage.setItem(STORAGE_KEYS.SUBMISSION_TOMBSTONES, JSON.stringify(t));
  } catch {
    // ignore
  }
}

function isLocallySuppressed(sub: StudentSubmission, t: SubmissionTombstones): boolean {
  const sentAt = sub.waktuKirim || "";
  if (t.resetAllAt && (!sentAt || sentAt <= t.resetAllAt)) return true;
  const clsReset = sub.siswaKelas ? t.classResetAt[sub.siswaKelas] : undefined;
  if (clsReset && (!sentAt || sentAt <= clsReset)) return true;
  const delAt = t.deletedIds[sub.id];
  if (delAt && (!sentAt || sentAt <= delAt)) return true;
  return false;
}

const ADMIN_EMAIL = "heru@smanike-gresik.sch.id";

let firebaseAppInstance: FirebaseApp | null = null;
let firebaseAuthInstance: Auth | null = null;
let firebaseDbInstance: Firestore | null = null;
let lastConnectionError: string | null = null;
let firestoreReachable = false;

// In-memory server Bearer token & stateless multi-instance recovery (never persisted to storage)
let serverAuthToken: string | null = null;
let inMemoryStatelessReauth: string | null = null;
let serverSyncAvailable = false;

function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function getServerAuthHeaders(): Record<string, string> {
  if (!serverAuthToken) return {};
  return { Authorization: `Bearer ${serverAuthToken}` };
}

export function hasActiveServerSession(): boolean {
  return Boolean(serverAuthToken);
}

export function clearServerSession(): void {
  serverAuthToken = null;
  inMemoryStatelessReauth = null;
}

function stripPassword(user: UserAccount): UserAccount {
  const { password: _pw, ...safe } = user;
  return safe;
}

function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const currentUser = firebaseAuthInstance?.currentUser;
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: currentUser?.uid,
      email: currentUser?.email,
      emailVerified: currentUser?.emailVerified,
      isAnonymous: currentUser?.isAnonymous,
      tenantId: currentUser?.tenantId,
      providerInfo:
        currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error("Firestore Error: ", JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export function getStoredFirebaseConfig(): FirebaseConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.FIREBASE_CFG);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed.apiKey && parsed.projectId && parsed.appId) {
        return {
          apiKey: parsed.apiKey,
          authDomain: parsed.authDomain || "",
          projectId: parsed.projectId,
          storageBucket: parsed.storageBucket || "",
          messagingSenderId: parsed.messagingSenderId || "",
          appId: parsed.appId,
          firestoreDatabaseId: parsed.firestoreDatabaseId || undefined,
        };
      }
    }
  } catch {
    // ignore
  }
  return {
    apiKey: defaultAppletConfig.apiKey || "",
    authDomain: defaultAppletConfig.authDomain || "",
    projectId: defaultAppletConfig.projectId || "",
    storageBucket: defaultAppletConfig.storageBucket || "",
    messagingSenderId: defaultAppletConfig.messagingSenderId || "",
    appId: defaultAppletConfig.appId || "",
    firestoreDatabaseId: defaultAppletConfig.firestoreDatabaseId || undefined,
  };
}

export function isFirebaseConfigured(cfg?: FirebaseConfig): boolean {
  const c = cfg || getStoredFirebaseConfig();
  return Boolean(c.apiKey.trim() && c.projectId.trim() && c.appId.trim());
}

async function testConnection(db: Firestore): Promise<boolean> {
  try {
    await Promise.race([
      getDocFromServer(doc(db, "test", "connection")),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("timeout")), 2200)
      ),
    ]);
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.includes("the client is offline") || error.message === "timeout")
    ) {
      return false;
    }
    return true;
  }
}

export async function checkServerSyncHealth(): Promise<boolean> {
  try {
    const resp = await fetch("/api/health");
    if (!resp.ok) {
      serverSyncAvailable = false;
      return false;
    }
    const data = (await resp.json()) as {
      ok?: boolean;
      sharedSync?: boolean;
    };
    serverSyncAvailable = Boolean(data.ok && data.sharedSync);
    return serverSyncAvailable;
  } catch {
    serverSyncAvailable = false;
    return false;
  }
}

export async function initFirebaseFromConfig(cfg?: FirebaseConfig): Promise<{
  connected: boolean;
  mode: "firebase" | "local";
  error?: string;
}> {
  await checkServerSyncHealth();

  const c = cfg || getStoredFirebaseConfig();
  if (!isFirebaseConfigured(c)) {
    firebaseAppInstance = null;
    firebaseAuthInstance = null;
    firebaseDbInstance = null;
    firestoreReachable = false;
    lastConnectionError = null;
    return { connected: false, mode: "local" };
  }

  try {
    if (getApps().length > 0) {
      for (const existing of getApps()) {
        await deleteApp(existing);
      }
    }
    firebaseAppInstance = initializeApp(c);
    firebaseAuthInstance = getAuth(firebaseAppInstance);
    firebaseDbInstance = c.firestoreDatabaseId
      ? getFirestore(firebaseAppInstance, c.firestoreDatabaseId)
      : getFirestore(firebaseAppInstance);

    firestoreReachable = true;
    lastConnectionError = null;

    void testConnection(firebaseDbInstance).then((reachable) => {
      firestoreReachable = reachable;
      lastConnectionError = reachable
        ? null
        : "Koneksi Firestore lambat atau sedang offline.";
    });

    return { connected: firestoreReachable, mode: "firebase" };
  } catch (err) {
    lastConnectionError =
      err instanceof Error ? err.message : "Gagal menginisialisasi Firebase SDK.";
    firebaseAppInstance = null;
    firebaseAuthInstance = null;
    firebaseDbInstance = null;
    firestoreReachable = false;
    return { connected: false, mode: "local", error: lastConnectionError };
  }
}

export async function saveFirebaseConfig(cfg: FirebaseConfig): Promise<{
  connected: boolean;
  mode: "firebase" | "local";
  error?: string;
}> {
  localStorage.setItem(STORAGE_KEYS.FIREBASE_CFG, JSON.stringify(cfg));
  return initFirebaseFromConfig(cfg);
}

export async function clearFirebaseConfig(): Promise<void> {
  localStorage.removeItem(STORAGE_KEYS.FIREBASE_CFG);
  await initFirebaseFromConfig();
}

export function getFirebaseRuntimeStatus(): {
  mode: "firebase" | "local";
  projectId: string;
  googleSignedIn: boolean;
  googleEmail: string | null;
  serverSynced: boolean;
  error: string | null;
} {
  const cfg = getStoredFirebaseConfig();
  const authUser = firebaseAuthInstance?.currentUser || null;
  if (firebaseDbInstance && isFirebaseConfigured(cfg)) {
    return {
      mode: "firebase",
      projectId: cfg.projectId,
      googleSignedIn: Boolean(authUser),
      googleEmail: authUser?.email || null,
      serverSynced: serverSyncAvailable,
      error: lastConnectionError,
    };
  }
  return {
    mode: "local",
    projectId: cfg.projectId || "",
    googleSignedIn: false,
    googleEmail: null,
    serverSynced: serverSyncAvailable,
    error: lastConnectionError,
  };
}

export function subscribeAuthReady(cb: (user: FirebaseAuthUser | null) => void): () => void {
  if (!firebaseAuthInstance) {
    cb(null);
    return () => {};
  }
  return onAuthStateChanged(firebaseAuthInstance, cb);
}

function readLocalList<T>(key: string, fallback: T[]): T[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) {
      localStorage.setItem(key, JSON.stringify(fallback));
      return fallback;
    }
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeLocalList<T>(key: string, items: T[]): void {
  localStorage.setItem(key, JSON.stringify(items));
}

function canUseCloudFirestore(): boolean {
  return Boolean(firebaseDbInstance && firebaseAuthInstance?.currentUser?.emailVerified);
}

// Public Student Roster (pre-login dropdown, no passwords or staff info)
export async function fetchPublicRoster(): Promise<UserAccount[]> {
  try {
    const resp = await fetch("/api/public-roster");
    if (resp.ok) {
      const data = (await resp.json()) as { roster?: UserAccount[] };
      if (Array.isArray(data.roster) && data.roster.length > 0) {
        serverSyncAvailable = true;
        return data.roster;
      }
    }
  } catch {
    // fallback below
  }
  return DEFAULT_USERS.filter((u) => u.role === "siswa" && u.aktif).map(stripPassword);
}

async function exchangeFirebaseUserForServerSessionInternal(
  fbUser: FirebaseAuthUser,
  options?: { roleHint?: UserRole; rosterStudentId?: string }
): Promise<{ user: UserAccount | null; error?: string }> {
  try {
    const idToken = await fbUser.getIdToken();
    const resp = await fetch("/api/auth/google-exchange", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        idToken,
        roleHint: options?.roleHint,
        rosterStudentId: options?.rosterStudentId,
      }),
    });
    const text = await resp.text();
    let data: { token?: string; user?: UserAccount; message?: string } = {};
    try {
      data = text ? (JSON.parse(text) as typeof data) : {};
    } catch {
      return {
        user: null,
        error: "Server ujian tidak merespons dengan benar saat verifikasi Google.",
      };
    }
    if (!resp.ok || !data.token || !data.user) {
      return {
        user: null,
        error: data.message || "Verifikasi sesi Google di server gagal.",
      };
    }
    inMemoryStatelessReauth = null;
    serverAuthToken = data.token;
    serverSyncAvailable = true;
    return { user: data.user };
  } catch {
    return {
      user: null,
      error: "Koneksi ke server ujian terputus saat memverifikasi akun Google.",
    };
  }
}

// Exchange active Firebase Google user for server Bearer session
export async function exchangeFirebaseUserForServerSession(
  fbUser: FirebaseAuthUser,
  options?: { roleHint?: UserRole; rosterStudentId?: string }
): Promise<UserAccount | null> {
  const result = await exchangeFirebaseUserForServerSessionInternal(fbUser, options);
  return result.user;
}

function formatGoogleAuthError(err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes("auth/popup-blocked")) {
    return new Error(
      "Jendela login Google diblokir oleh browser. Izinkan pop-up untuk situs ini atau gunakan login User & Kata Sandi di atas (misal: heru / admin, sandi: 123)."
    );
  }
  if (msg.includes("auth/popup-closed-by-user") || msg.includes("auth/cancelled-popup-request")) {
    return new Error("Login Google dibatalkan sebelum selesai.");
  }
  if (msg.includes("auth/unauthorized-domain")) {
    return new Error(
      "Domain ini belum terdaftar di Authorized Domains Firebase Auth. Gunakan login User & Kata Sandi di atas (misal: heru atau admin, sandi: 123) untuk langsung masuk."
    );
  }
  if (
    msg.includes("auth/operation-not-supported-in-this-environment") ||
    msg.includes("auth/web-storage-unsupported")
  ) {
    return new Error(
      "Browser membatasi pop-up Google di dalam iframe pratinjau. Gunakan login User & Kata Sandi di atas (admin / heru, sandi: 123) atau buka aplikasi di tab baru."
    );
  }
  if (msg.includes("auth/network-request-failed")) {
    return new Error("Koneksi internet bermasalah saat menghubungi Google Auth.");
  }
  if (msg.includes("auth/internal-error")) {
    return new Error(
      "Layanan pop-up Google mengalami gangguan sementara. Silakan gunakan login User & Kata Sandi di atas."
    );
  }
  return err instanceof Error ? err : new Error("Gagal masuk dengan Google.");
}

// Google Sign-In (Firebase Auth + Server Sync)
export async function loginWithGoogle(options?: {
  roleHint?: UserRole;
  rosterStudent?: UserAccount | null;
}): Promise<{ user: UserAccount; notice?: string }> {
  if (!firebaseAuthInstance || !firebaseDbInstance) {
    throw new Error("Firebase Auth belum siap. Pastikan konfigurasi Firebase tersedia.");
  }

  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });

  let cred;
  try {
    cred = await signInWithPopup(firebaseAuthInstance, provider);
  } catch (err) {
    throw formatGoogleAuthError(err);
  }

  const fbUser = cred.user;
  const email = (fbUser.email || "").toLowerCase();
  const uid = fbUser.uid;

  const cfg = getStoredFirebaseConfig();
  const isCustomProject = Boolean(cfg.projectId && cfg.projectId !== defaultAppletConfig.projectId);

  // Exchange verified Google ID token for shared cross-device server session
  const exchange = await exchangeFirebaseUserForServerSessionInternal(fbUser, {
    roleHint: options?.roleHint,
    rosterStudentId: options?.rosterStudent?.id,
  });

  if (!exchange.user && !isCustomProject) {
    throw new Error(
      exchange.error ||
        "Gagal menghubungkan akun Google ke server ujian. Silakan coba lagi atau gunakan User & Kata Sandi."
    );
  }

  const serverUser = exchange.user;
  let resolvedRole: UserRole = serverUser?.role || (email === ADMIN_EMAIL ? "admin" : "siswa");
  let resolvedName = serverUser?.nama || fbUser.displayName || email.split("@")[0] || "Pengguna";
  let resolvedKelas = serverUser?.kelas || options?.rosterStudent?.kelas;
  let resolvedNis = serverUser?.nisNip || options?.rosterStudent?.nisNip || "-";
  let existingUserSnapData: Partial<UserAccount> | null = null;
  let adminAlreadyExists = false;

  if (email === ADMIN_EMAIL) {
    resolvedRole = "admin";
    resolvedName = fbUser.displayName || "Heru (Admin SMKN 1 Sidayu)";
    try {
      const [adminSnap, userSnap] = await Promise.all([
        getDoc(doc(firebaseDbInstance, "admins", uid)),
        getDoc(doc(firebaseDbInstance, "users", uid)),
      ]);
      adminAlreadyExists = adminSnap.exists();
      if (userSnap.exists()) {
        existingUserSnapData = userSnap.data() as Partial<UserAccount>;
      }
    } catch {
      // ignore read fallback
    }
  } else {
    try {
      const adminSnap = await getDoc(doc(firebaseDbInstance, "admins", uid));
      if (adminSnap.exists()) {
        resolvedRole = "admin";
        adminAlreadyExists = true;
      } else {
        const teacherSnap = await getDoc(doc(firebaseDbInstance, "teachers", uid));
        if (teacherSnap.exists()) {
          resolvedRole = "guru";
        }
      }
      const userSnap = await getDoc(doc(firebaseDbInstance, "users", uid));
      if (userSnap.exists()) {
        existingUserSnapData = userSnap.data() as Partial<UserAccount>;
        resolvedRole = existingUserSnapData.role || resolvedRole;
        resolvedName = existingUserSnapData.nama || resolvedName;
        resolvedKelas = existingUserSnapData.kelas || resolvedKelas;
        resolvedNis = existingUserSnapData.nisNip || resolvedNis;
      }
    } catch {
      // ignore fallback
    }
  }

  if (options?.rosterStudent && resolvedRole === "siswa" && !existingUserSnapData) {
    resolvedName = options.rosterStudent.nama;
    resolvedKelas = options.rosterStudent.kelas;
    resolvedNis = options.rosterStudent.nisNip || "-";
  }

  const account: UserAccount = serverUser
    ? {
        ...serverUser,
        uid,
      }
    : {
        id: uid,
        uid,
        nama: resolvedName,
        email,
        role: resolvedRole,
        kelas: resolvedRole === "siswa" ? resolvedKelas || "X APHPi 1" : undefined,
        nisNip: resolvedNis,
        aktif: true,
        dibuatPada: existingUserSnapData?.dibuatPada || new Date().toISOString(),
      };

  try {
    const safeName = (account.nama || "Pengguna").trim().slice(0, 120);
    const validName = safeName.length >= 2 ? safeName : "Pengguna";
    const safeNis = account.nisNip ? String(account.nisNip).slice(0, 60) : undefined;
    const safeKelas = account.kelas ? String(account.kelas).slice(0, 40) : undefined;
    const safeCreatedAt = (existingUserSnapData?.dibuatPada || account.dibuatPada || new Date().toISOString()).slice(0, 40);

    if (existingUserSnapData) {
      if (email === ADMIN_EMAIL || resolvedRole === "admin") {
        const adminPayload: Record<string, unknown> = {
          id: uid,
          uid,
          nama: validName,
          email: account.email,
          role: "admin",
          aktif: true,
          dibuatPada: safeCreatedAt,
        };
        if (safeNis) adminPayload.nisNip = safeNis;
        await setDoc(doc(firebaseDbInstance, "users", uid), adminPayload);
      } else {
        // Non-admin update must only touch ['nama', 'kelas', 'nisNip'] per firestore.rules
        const updateFields: Record<string, unknown> = {
          nama: validName,
        };
        if (safeKelas) updateFields.kelas = safeKelas;
        if (safeNis) updateFields.nisNip = safeNis;
        await updateDoc(doc(firebaseDbInstance, "users", uid), updateFields);
      }
    } else if (email === ADMIN_EMAIL || resolvedRole === "siswa") {
      // Non-admins can only create users/{uid} when role == 'siswa' per firestore.rules
      const createPayload: Record<string, unknown> = {
        id: uid,
        uid,
        nama: validName,
        email: account.email,
        role: email === ADMIN_EMAIL ? "admin" : "siswa",
        aktif: account.aktif,
        dibuatPada: safeCreatedAt,
      };
      if (safeKelas && email !== ADMIN_EMAIL) createPayload.kelas = safeKelas;
      if (safeNis) createPayload.nisNip = safeNis;
      await setDoc(doc(firebaseDbInstance, "users", uid), createPayload);
    }

    if (resolvedRole === "admin" && email === ADMIN_EMAIL && !adminAlreadyExists) {
      await setDoc(doc(firebaseDbInstance, "admins", uid), {
        uid,
        email,
        nama: validName,
        createdAt: new Date().toISOString().slice(0, 40),
      });
    }
  } catch (err) {
    if (serverUser) {
      console.warn("Non-fatal Firestore mirror warning during Google login:", err);
    } else {
      handleFirestoreError(err, OperationType.WRITE, `users/${uid}`);
    }
  }

  return {
    user: account,
    notice: `Masuk dengan Google (${email}) — Sinkronisasi Cloud & Lintas Perangkat aktif.`,
  };
}

// School User (Username / NIS / Email / Nama) & Password Login -> Server Verified
export async function loginWithCredentials(
  identifier: string,
  password: string
): Promise<{ user: UserAccount; notice?: string }> {
  const clean = identifier.trim();
  if (!clean) {
    throw new Error("Masukkan User (Username, NIS, atau Email) terlebih dahulu.");
  }
  if (!password) {
    throw new Error("Masukkan kata sandi terlebih dahulu.");
  }

  let resp: Response;
  try {
    resp = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifier: clean, password }),
    });
  } catch {
    throw new Error(
      "Tidak dapat terhubung ke server ujian. Periksa koneksi internet Anda lalu coba lagi."
    );
  }

  const rawText = await resp.text();
  let data: { token?: string; user?: UserAccount; message?: string } = {};
  try {
    data = rawText ? (JSON.parse(rawText) as typeof data) : {};
  } catch {
    throw new Error(
      "Server ujian sedang memulai ulang atau tidak merespons JSON. Muat ulang halaman lalu coba masuk kembali."
    );
  }

  if (!resp.ok || !data.token || !data.user) {
    throw new Error(data.message || "User atau kata sandi tidak sesuai.");
  }

  inMemoryStatelessReauth = encodeUtf8Base64(`${clean}\n${password}`);
  serverAuthToken = data.token;
  serverSyncAvailable = true;
  return { user: data.user };
}

export async function logoutAccount(): Promise<void> {
  clearServerSession();
  if (firebaseAuthInstance?.currentUser) {
    try {
      await signOut(firebaseAuthInstance);
    } catch {
      // ignore
    }
  }
}

export async function apiFetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const sendRequest = async (extraHeaders?: Record<string, string>) => {
    return fetch(url, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...getServerAuthHeaders(),
        ...(extraHeaders || {}),
        ...(init?.headers || {}),
      },
    });
  };

  let resp = await sendRequest();

  if (resp.status === 401) {
    const fbUser = firebaseAuthInstance?.currentUser;
    if (fbUser) {
      try {
        const freshIdToken = await fbUser.getIdToken(true);
        resp = await sendRequest({ "X-Firebase-Id-Token": freshIdToken });
      } catch {
        // fall through
      }
    } else if (inMemoryStatelessReauth) {
      resp = await sendRequest({ "X-Stateless-Reauth": inMemoryStatelessReauth });
    }
  }

  const refreshedToken = resp.headers.get("X-Refreshed-Token");
  if (refreshedToken) {
    serverAuthToken = refreshedToken;
  }

  const data = (await resp.json().catch(() => ({}))) as T & { message?: string; error?: string };
  if (resp.status === 401) {
    clearServerSession();
    const msg = data.message || "Sesi login telah berakhir. Silakan masuk kembali.";
    throw new Error(msg.includes("Sesi login") ? msg : `Sesi login berakhir: ${msg}`);
  }
  if (!resp.ok) {
    throw new Error(data.message || "Gagal berkomunikasi dengan server rekap.");
  }
  return data;
}

// Users CRUD (Server Primary + Firestore Mirror for Google Admin)
export async function fetchUsers(): Promise<UserAccount[]> {
  if (serverAuthToken) {
    try {
      const data = await apiFetchJson<{ users: UserAccount[] }>("/api/users");
      writeLocalList(STORAGE_KEYS.USERS, data.users.map(stripPassword));
      return data.users;
    } catch (err) {
      if (err instanceof Error && err.message.includes("Sesi login")) {
        throw err;
      }
    }
  }

  const local = readLocalList<UserAccount>(
    STORAGE_KEYS.USERS,
    DEFAULT_USERS.map(stripPassword)
  );
  if (!canUseCloudFirestore() || !firebaseDbInstance) return local;

  const authUser = firebaseAuthInstance!.currentUser!;
  try {
    if ((authUser.email || "").toLowerCase() === ADMIN_EMAIL) {
      const snap = await getDocs(collection(firebaseDbInstance, "users"));
      if (snap.empty) {
        return local;
      }
      const cloudList = snap.docs.map((d) => stripPassword(d.data() as UserAccount));
      const mergedMap = new Map<string, UserAccount>();
      local.forEach((u) => mergedMap.set(u.id, stripPassword(u)));
      cloudList.forEach((u) => mergedMap.set(u.id, u));
      const merged = Array.from(mergedMap.values());
      writeLocalList(STORAGE_KEYS.USERS, merged);
      return merged;
    } else {
      const q = query(
        collection(firebaseDbInstance, "users"),
        where("uid", "==", authUser.uid)
      );
      const snap = await getDocs(q);
      return snap.docs.map((d) => stripPassword(d.data() as UserAccount));
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, "users");
  }
}

export async function upsertUser(user: UserAccount): Promise<UserAccount[]> {
  let updated: UserAccount[] = [];
  if (serverAuthToken) {
    const data = await apiFetchJson<{ users: UserAccount[] }>("/api/users", {
      method: "POST",
      body: JSON.stringify({ user }),
    });
    updated = data.users;
    writeLocalList(STORAGE_KEYS.USERS, updated.map(stripPassword));
  } else {
    const local = readLocalList<UserAccount>(
      STORAGE_KEYS.USERS,
      DEFAULT_USERS.map(stripPassword)
    );
    const safeUser = stripPassword(user);
    const idx = local.findIndex((u) => u.id === safeUser.id);
    updated = idx >= 0 ? local.map((u) => (u.id === safeUser.id ? safeUser : u)) : [safeUser, ...local];
    writeLocalList(STORAGE_KEYS.USERS, updated);
  }

  if (canUseCloudFirestore() && firebaseDbInstance) {
    const safePayload: Record<string, unknown> = {
      id: user.id,
      nama: user.nama,
      email: user.email,
      role: user.role,
      aktif: user.aktif,
      dibuatPada: user.dibuatPada,
    };
    if (user.uid) safePayload.uid = user.uid;
    if (user.kelas) safePayload.kelas = user.kelas;
    if (user.nisNip) safePayload.nisNip = user.nisNip;

    try {
      await setDoc(doc(firebaseDbInstance, "users", user.id), safePayload);
      if (user.role === "guru" && user.uid) {
        await setDoc(doc(firebaseDbInstance, "teachers", user.uid), {
          uid: user.uid,
          email: user.email,
          nama: user.nama,
          createdAt: new Date().toISOString(),
        });
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `users/${user.id}`);
    }
  }
  return updated;
}

export async function removeUser(userId: string): Promise<UserAccount[]> {
  let updated: UserAccount[] = [];
  if (serverAuthToken) {
    const data = await apiFetchJson<{ users: UserAccount[] }>(
      `/api/users/${encodeURIComponent(userId)}`,
      { method: "DELETE" }
    );
    updated = data.users;
    writeLocalList(STORAGE_KEYS.USERS, updated.map(stripPassword));
  } else {
    const local = readLocalList<UserAccount>(
      STORAGE_KEYS.USERS,
      DEFAULT_USERS.map(stripPassword)
    );
    updated = local.filter((u) => u.id !== userId);
    writeLocalList(STORAGE_KEYS.USERS, updated);
  }

  if (canUseCloudFirestore() && firebaseDbInstance) {
    try {
      await deleteDoc(doc(firebaseDbInstance, "users", userId));
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `users/${userId}`);
    }
  }
  return updated;
}

// Exam Questions CRUD (Server Primary + Firestore Mirror)
export async function fetchQuestions(): Promise<ExamQuestion[]> {
  if (serverAuthToken) {
    try {
      const data = await apiFetchJson<{ questions: ExamQuestion[] }>("/api/questions");
      writeLocalList(STORAGE_KEYS.QUESTIONS, data.questions);
      return data.questions;
    } catch (err) {
      if (err instanceof Error && err.message.includes("Sesi login")) {
        throw err;
      }
    }
  }

  const local = readLocalList<ExamQuestion>(STORAGE_KEYS.QUESTIONS, DEFAULT_QUESTIONS);
  if (!canUseCloudFirestore() || !firebaseDbInstance) return local;

  const authUser = firebaseAuthInstance!.currentUser!;
  try {
    if ((authUser.email || "").toLowerCase() === ADMIN_EMAIL) {
      const snap = await getDocs(collection(firebaseDbInstance, "soal_ujian"));
      if (snap.empty) {
        return local;
      }
      const list = snap.docs.map((d) => d.data() as ExamQuestion);
      list.sort((a, b) => (b.dibuatPada || "").localeCompare(a.dibuatPada || ""));
      writeLocalList(STORAGE_KEYS.QUESTIONS, list);
      return list;
    } else {
      const qActive = query(
        collection(firebaseDbInstance, "soal_ujian"),
        where("aktif", "==", true)
      );
      const snap = await getDocs(qActive);
      if (snap.empty) return local;
      const list = snap.docs.map((d) => d.data() as ExamQuestion);
      const mergedMap = new Map<string, ExamQuestion>();
      local.forEach((item) => mergedMap.set(item.id, { ...item, aktif: false }));
      list.forEach((item) => mergedMap.set(item.id, item));
      const merged = Array.from(mergedMap.values());
      writeLocalList(STORAGE_KEYS.QUESTIONS, merged);
      return merged;
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, "soal_ujian");
  }
}

export async function saveQuestion(question: ExamQuestion): Promise<ExamQuestion[]> {
  const authUser = firebaseAuthInstance?.currentUser;
  const enriched: ExamQuestion = {
    ...question,
    guruUid: question.guruUid || authUser?.uid,
    guruEmail: question.guruEmail || authUser?.email || ADMIN_EMAIL,
  };

  let next: ExamQuestion[];
  if (serverAuthToken) {
    const data = await apiFetchJson<{ questions: ExamQuestion[] }>("/api/questions", {
      method: "POST",
      body: JSON.stringify({ question: enriched }),
    });
    next = data.questions;
  } else {
    const local = readLocalList<ExamQuestion>(STORAGE_KEYS.QUESTIONS, DEFAULT_QUESTIONS);
    next = enriched.aktif ? local.map((q) => ({ ...q, aktif: false })) : local;
    const exists = next.some((q) => q.id === enriched.id);
    next = exists ? next.map((q) => (q.id === enriched.id ? enriched : q)) : [enriched, ...next];
  }
  writeLocalList(STORAGE_KEYS.QUESTIONS, next);

  if (canUseCloudFirestore() && firebaseDbInstance) {
    try {
      for (const q of next) {
        await setDoc(doc(firebaseDbInstance, "soal_ujian", q.id), {
          ...q,
          guruUid: q.guruUid || authUser?.uid || "",
          guruEmail: q.guruEmail || authUser?.email || ADMIN_EMAIL,
        });
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `soal_ujian/${enriched.id}`);
    }
  }
  return next;
}

export async function activateQuestion(questionId: string): Promise<ExamQuestion[]> {
  let next: ExamQuestion[];
  if (serverAuthToken) {
    const data = await apiFetchJson<{ questions: ExamQuestion[] }>(
      `/api/questions/${encodeURIComponent(questionId)}/activate`,
      { method: "POST" }
    );
    next = data.questions;
  } else {
    const local = readLocalList<ExamQuestion>(STORAGE_KEYS.QUESTIONS, DEFAULT_QUESTIONS);
    next = local.map((q) => ({ ...q, aktif: q.id === questionId }));
  }
  writeLocalList(STORAGE_KEYS.QUESTIONS, next);

  if (canUseCloudFirestore() && firebaseDbInstance) {
    const authUser = firebaseAuthInstance?.currentUser;
    try {
      for (const q of next) {
        await setDoc(doc(firebaseDbInstance, "soal_ujian", q.id), {
          ...q,
          guruUid: q.guruUid || authUser?.uid || "",
          guruEmail: q.guruEmail || authUser?.email || ADMIN_EMAIL,
        });
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `soal_ujian/${questionId}`);
    }
  }
  return next;
}

export async function removeQuestion(questionId: string): Promise<ExamQuestion[]> {
  let next: ExamQuestion[];
  if (serverAuthToken) {
    const data = await apiFetchJson<{ questions: ExamQuestion[] }>(
      `/api/questions/${encodeURIComponent(questionId)}`,
      { method: "DELETE" }
    );
    next = data.questions;
  } else {
    const local = readLocalList<ExamQuestion>(STORAGE_KEYS.QUESTIONS, DEFAULT_QUESTIONS);
    next = local.filter((q) => q.id !== questionId);
    if (next.length > 0 && !next.some((q) => q.aktif)) {
      next[0] = { ...next[0], aktif: true };
    }
  }
  writeLocalList(STORAGE_KEYS.QUESTIONS, next);

  if (canUseCloudFirestore() && firebaseDbInstance) {
    try {
      await deleteDoc(doc(firebaseDbInstance, "soal_ujian", questionId));
      if (next.length > 0) {
        await setDoc(doc(firebaseDbInstance, "soal_ujian", next[0].id), next[0]);
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `soal_ujian/${questionId}`);
    }
  }
  return next;
}

// Submissions CRUD (Shared Cross-Device Server Store + Firestore Mirror)
export async function fetchSubmissions(sessionUser?: UserAccount | null): Promise<StudentSubmission[]> {
  let serverList: StudentSubmission[] | null = null;
  if (serverAuthToken) {
    try {
      const data = await apiFetchJson<{ submissions: StudentSubmission[] }>("/api/submissions");
      serverList = data.submissions;
      writeLocalList(STORAGE_KEYS.SUBMISSIONS, serverList);
    } catch (err) {
      if (err instanceof Error && err.message.includes("Sesi login")) {
        throw err;
      }
    }
  }

  const baseList = serverList ?? readLocalList<StudentSubmission>(STORAGE_KEYS.SUBMISSIONS, []);
  if (!canUseCloudFirestore() || !firebaseDbInstance) return baseList;

  const authUser = firebaseAuthInstance!.currentUser!;
  try {
    let snap;
    if ((authUser.email || "").toLowerCase() === ADMIN_EMAIL || sessionUser?.role === "guru") {
      snap = await getDocs(
        query(collection(firebaseDbInstance, "hasil_ujian"), where("nilaiOtomatis", ">=", 0))
      );
    } else {
      const qSiswa = query(
        collection(firebaseDbInstance, "hasil_ujian"),
        where("nilaiOtomatis", ">=", 0)
      );
      snap = await getDocs(qSiswa);
    }

    const tombstones = readSubmissionTombstones();
    const allCloudList = snap.docs
      .map((d) => d.data() as StudentSubmission)
      .filter((s) => !isLocallySuppressed(s, tombstones));
    const cloudList =
      (authUser.email || "").toLowerCase() === ADMIN_EMAIL || sessionUser?.role === "guru"
        ? allCloudList
        : allCloudList.filter(
            (s) => s.siswaUid === authUser.uid || (sessionUser && s.siswaId === sessionUser.id)
          );
    const mergedMap = new Map<string, StudentSubmission>();
    cloudList.forEach((s) => mergedMap.set(s.id, s));
    baseList.forEach((s) => mergedMap.set(s.id, s));
    const merged = Array.from(mergedMap.values()).sort((a, b) =>
      (b.waktuKirim || "").localeCompare(a.waktuKirim || "")
    );
    writeLocalList(STORAGE_KEYS.SUBMISSIONS, merged);
    return merged;
  } catch (err) {
    if (serverList !== null) {
      console.warn("Non-fatal Firestore submissions mirror warning:", err);
      return baseList;
    }
    handleFirestoreError(err, OperationType.LIST, "hasil_ujian");
  }
}

export function subscribeRealtimeExamUpdates(
  _sessionUser: UserAccount,
  onRemoteUpdate: () => void
): () => void {
  if (!firebaseDbInstance || !isFirebaseConfigured()) {
    return () => {};
  }

  let firstQuestionSnap = true;
  let firstSubSnap = true;

  const unsubQuestions = onSnapshot(
    query(
      collection(firebaseDbInstance, "soal_ujian"),
      where("generatorMode", "in", ["gemini", "bawaan", "manual"])
    ),
    () => {
      if (firstQuestionSnap) {
        firstQuestionSnap = false;
        return;
      }
      onRemoteUpdate();
    },
    (error) => {
      console.warn("Realtime soal_ujian warning:", error?.message || error);
    }
  );

  const subTarget = query(
    collection(firebaseDbInstance, "hasil_ujian"),
    where("nilaiOtomatis", ">=", 0)
  );

  const unsubSubmissions = onSnapshot(
    subTarget,
    () => {
      if (firstSubSnap) {
        firstSubSnap = false;
        return;
      }
      onRemoteUpdate();
    },
    (error) => {
      console.warn("Realtime hasil_ujian warning:", error?.message || error);
    }
  );

  return () => {
    unsubQuestions();
    unsubSubmissions();
  };
}

export async function saveSubmission(submission: StudentSubmission): Promise<StudentSubmission[]> {
  const authUser = firebaseAuthInstance?.currentUser;
  const enriched: StudentSubmission = {
    ...submission,
    siswaUid: submission.siswaUid || authUser?.uid || submission.siswaId,
    guruEmail: submission.guruEmail || ADMIN_EMAIL,
  };

  const tombstones = readSubmissionTombstones();
  if (tombstones.deletedIds[enriched.id]) {
    delete tombstones.deletedIds[enriched.id];
    writeSubmissionTombstones(tombstones);
  }
  if (!serverAuthToken && isLocallySuppressed(enriched, tombstones)) {
    const t = readSubmissionTombstones();
    const maxBarrier = [
      t.resetAllAt,
      enriched.siswaKelas ? t.classResetAt[enriched.siswaKelas] : undefined,
      t.deletedIds[enriched.id],
    ]
      .filter((x): x is string => Boolean(x))
      .sort()
      .pop();
    if (maxBarrier) {
      const parsed = Date.parse(maxBarrier);
      enriched.waktuKirim = Number.isFinite(parsed)
        ? new Date(parsed + 1).toISOString()
        : new Date().toISOString();
    }
  }

  let next: StudentSubmission[];
  if (serverAuthToken) {
    const data = await apiFetchJson<{ submissions: StudentSubmission[] }>("/api/submissions", {
      method: "POST",
      body: JSON.stringify({ submission: enriched }),
    });
    next = data.submissions;
  } else {
    const local = readLocalList<StudentSubmission>(STORAGE_KEYS.SUBMISSIONS, []);
    const exists = local.some((s) => s.id === enriched.id);
    next = exists
      ? local.map((s) => (s.id === enriched.id ? enriched : s))
      : [enriched, ...local];
  }
  writeLocalList(STORAGE_KEYS.SUBMISSIONS, next);

  const cfg = getStoredFirebaseConfig();
  const isCustomProject = cfg.projectId && cfg.projectId !== defaultAppletConfig.projectId;
  if (canUseCloudFirestore() && firebaseDbInstance && (!serverAuthToken || isCustomProject)) {
    try {
      const docRef = doc(firebaseDbInstance, "hasil_ujian", enriched.id);
      if (enriched.ditinjauOleh) {
        const snap = await getDoc(docRef);
        if (snap.exists()) {
          await updateDoc(docRef, {
            nilaiAkhir: enriched.nilaiAkhir,
            catatanGuru: enriched.catatanGuru || "",
            ditinjauOleh: enriched.ditinjauOleh,
            waktuTinjau: enriched.waktuTinjau || new Date().toISOString(),
          });
          return next;
        }
      }

      const payload: Record<string, unknown> = {
        id: enriched.id,
        questionId: enriched.questionId,
        judulKasus: enriched.judulKasus,
        siswaId: enriched.siswaId,
        siswaUid: enriched.siswaUid,
        siswaNama: enriched.siswaNama,
        siswaKelas: enriched.siswaKelas,
        siswaNis: enriched.siswaNis,
        guruEmail: enriched.guruEmail,
        jawaban: enriched.jawaban,
        flowchart: enriched.flowchart,
        nilaiOtomatis: enriched.nilaiOtomatis,
        nilaiAkhir: enriched.nilaiAkhir,
        komponenNilai: enriched.komponenNilai,
        interpretasi: enriched.interpretasi,
        waktuKirim: enriched.waktuKirim,
      };
      if (enriched.catatanGuru) payload.catatanGuru = enriched.catatanGuru;
      if (enriched.ditinjauOleh) payload.ditinjauOleh = enriched.ditinjauOleh;
      if (enriched.waktuTinjau) payload.waktuTinjau = enriched.waktuTinjau;

      await setDoc(docRef, payload);
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `hasil_ujian/${enriched.id}`);
    }
  }
  return next;
}

export async function removeSubmission(submissionId: string): Promise<StudentSubmission[]> {
  const tombstones = readSubmissionTombstones();
  tombstones.deletedIds[submissionId] = new Date().toISOString();
  writeSubmissionTombstones(tombstones);

  let next: StudentSubmission[];
  if (serverAuthToken) {
    const data = await apiFetchJson<{ submissions: StudentSubmission[] }>(
      `/api/submissions/${encodeURIComponent(submissionId)}`,
      { method: "DELETE" }
    );
    next = data.submissions;
  } else {
    const local = readLocalList<StudentSubmission>(STORAGE_KEYS.SUBMISSIONS, []);
    next = local.filter((s) => s.id !== submissionId);
  }
  writeLocalList(STORAGE_KEYS.SUBMISSIONS, next);

  if (canUseCloudFirestore() && firebaseDbInstance) {
    try {
      await deleteDoc(doc(firebaseDbInstance, "hasil_ujian", submissionId));
    } catch (err) {
      if (serverAuthToken) {
        console.warn("Non-fatal Firestore single submission delete warning:", err);
      } else {
        handleFirestoreError(err, OperationType.DELETE, `hasil_ujian/${submissionId}`);
      }
    }
  }
  return next;
}

export async function resetSubmissions(kelas?: string): Promise<StudentSubmission[]> {
  const cleanClass = (kelas || "").trim();
  const currentLocal = readLocalList<StudentSubmission>(STORAGE_KEYS.SUBMISSIONS, []);
  const idsToDelete = new Set<string>(
    currentLocal
      .filter((s) => (!cleanClass ? true : s.siswaKelas === cleanClass))
      .map((s) => s.id)
  );

  if (canUseCloudFirestore() && firebaseDbInstance) {
    try {
      const snap = await getDocs(
        query(collection(firebaseDbInstance, "hasil_ujian"), where("nilaiOtomatis", ">=", 0))
      );
      snap.docs.forEach((d) => {
        const sub = d.data() as StudentSubmission;
        if (!cleanClass || sub.siswaKelas === cleanClass) {
          idsToDelete.add(d.id);
        }
      });
    } catch {
      // ignore pre-scan error
    }
  }

  const nowIso = new Date().toISOString();
  const tombstones = readSubmissionTombstones();
  if (cleanClass) {
    tombstones.classResetAt[cleanClass] = nowIso;
  } else {
    tombstones.resetAllAt = nowIso;
    tombstones.classResetAt = {};
    tombstones.deletedIds = {};
  }
  writeSubmissionTombstones(tombstones);

  let next: StudentSubmission[];
  if (serverAuthToken) {
    const endpoint = cleanClass
      ? `/api/submissions?kelas=${encodeURIComponent(cleanClass)}`
      : "/api/submissions";
    const data = await apiFetchJson<{ submissions: StudentSubmission[] }>(endpoint, {
      method: "DELETE",
    });
    next = data.submissions;
  } else {
    next = cleanClass
      ? currentLocal.filter((s) => s.siswaKelas !== cleanClass)
      : [];
  }
  writeLocalList(STORAGE_KEYS.SUBMISSIONS, next);

  if (canUseCloudFirestore() && firebaseDbInstance && idsToDelete.size > 0) {
    try {
      await Promise.all(
        Array.from(idsToDelete).map((id) =>
          deleteDoc(doc(firebaseDbInstance!, "hasil_ujian", id))
        )
      );
    } catch (err) {
      if (serverAuthToken) {
        console.warn("Non-fatal Firestore reset submissions warning:", err);
      } else {
        handleFirestoreError(err, OperationType.DELETE, "hasil_ujian");
      }
    }
  }
  return next;
}
