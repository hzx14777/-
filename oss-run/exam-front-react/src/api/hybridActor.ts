/**
 * 混合包（离线 App + 在线同步）身份透传
 *
 * 背景：离线混合包的在线令牌由后台静默登录换取——学生用本人账号，教师/管理员用只读服务账号
 * （ai_tutor）。若在线请求直接使用该令牌，教师在 App 里提交的反馈会被记到服务账号名下，
 * 管理员端（同样是服务账号令牌）调用管理员接口会 403 并回退本地离线数据，于是「反馈问题」
 * 无法在教师/学生与管理员之间真正联通。
 *
 * 方案：混合包的反馈问题与同步长连接请求附带 `X-YJ-Actor`（base64url JSON，当前离线登录用户
 * 的真实身份：id / role / account / realName / studentNo）。服务端仅对指定服务账号（ai_tutor）
 * 解析该头，且只作用于反馈问题相关接口与同步订阅；Web 在线形态与真实用户令牌完全不受影响。
 */
import { config } from '../env';

const SESSION_USER_KEY = 'yj_user';
const OFFLINE_USER_KEY = 'yj_offline_user';

interface RawActor {
  id?: string;
  userId?: string;
  role?: string;
  roles?: string[];
  account?: string;
  realName?: string;
  name?: string;
  studentNo?: string;
}

function base64UrlEncode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  bytes.forEach((b) => {
    bin += String.fromCharCode(b);
  });
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 离线会话当前用户的身份编码；非离线混合包或无会话时返回空串 */
export function hybridActorToken(): string {
  if (!config.offlineDemo) return '';
  try {
    const raw = sessionStorage.getItem(SESSION_USER_KEY) || localStorage.getItem(OFFLINE_USER_KEY) || '';
    if (!raw) return '';
    const u = JSON.parse(raw) as RawActor;
    const id = String(u.id || u.userId || '').trim();
    const role = String((Array.isArray(u.roles) && u.roles[0]) || u.role || '').trim();
    if (!id || !role) return '';
    return base64UrlEncode(
      JSON.stringify({
        id,
        role,
        account: String(u.account || ''),
        realName: String(u.realName || u.name || u.account || ''),
        studentNo: String(u.studentNo || '')
      })
    );
  } catch {
    return '';
  }
}

/** 在请求头中附带离线用户身份（无会话时原样返回 extra） */
export function hybridActorHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const token = hybridActorToken();
  return token ? { ...extra, 'X-YJ-Actor': token } : { ...extra };
}
