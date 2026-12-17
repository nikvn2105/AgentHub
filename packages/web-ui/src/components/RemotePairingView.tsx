import React, { useState } from 'react';
import { Bell, QrCode, Shield, Smartphone, Trash2, KeyRound } from 'lucide-react';
import { HubSettings, PairedDevice } from '@agenthub/shared';
import {
  apiRequest,
  isIosNativeBridgeAvailable,
  sendIosNativeNotification,
  subscribeToWebPush,
} from '../api/client';

interface RemotePairingViewProps {
  settings: HubSettings;
  devices: PairedDevice[];
  hasShellPin: boolean;
  onUpdateSettings: (patch: Partial<HubSettings>) => Promise<void>;
  onRefreshState: () => Promise<void>;
}

export const RemotePairingView: React.FC<RemotePairingViewProps> = ({
  settings,
  devices,
  hasShellPin,
  onUpdateSettings,
  onRefreshState,
}) => {
  const [qrSvg, setQrSvg] = useState<string | null>(null);
  const [pairingUrl, setPairingUrl] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [oldPin, setOldPin] = useState('');
  const [pin, setPin] = useState('');
  const [pinMsg, setPinMsg] = useState<string | null>(null);
  const [pushMsg, setPushMsg] = useState<string | null>(null);

  const handleEnablePush = async () => {
    setPushMsg(null);
    try {
      const msg = await subscribeToWebPush();
      setPushMsg(msg);
    } catch (err: unknown) {
      setPushMsg(err instanceof Error ? err.message : 'Không thể bật Web Push.');
    }
  };

  const handleTestPush = async () => {
    setPushMsg(null);
    try {
      if (isIosNativeBridgeAvailable()) {
        sendIosNativeNotification(
          'AgentHub — Thông báo thử',
          'Thông báo trực tiếp từ app iOS AgentHub hoạt động bình thường!',
          `test-${Date.now()}`,
        );
        setPushMsg('Đã gửi thông báo thử trực tiếp trên app iOS AgentHub!');
        return;
      }
      const res = await apiRequest<{ sent: number; failed: number; subscriptions: number }>(
        '/api/push/test',
        { method: 'POST' },
      );
      setPushMsg(
        res.subscriptions === 0
          ? 'Chưa có thiết bị nào đăng ký nhận thông báo. Hãy bấm "Bật thông báo" trước.'
          : `Đã gửi thử thông báo tới ${res.sent}/${res.subscriptions} thiết bị.`,
      );
    } catch (err: unknown) {
      setPushMsg(err instanceof Error ? err.message : 'Không thể gửi thử thông báo.');
    }
  };

  const handleGenerateQr = async () => {
    const res = await apiRequest<{ qrSvg: string; pairingUrl: string; expiresAt: string }>(
      '/api/remote/pairing',
      {
        method: 'POST',
        body: JSON.stringify({
          baseUrl: settings.remotePublicUrl || window.location.origin,
        }),
      },
    );
    setQrSvg(res.qrSvg);
    setPairingUrl(res.pairingUrl);
    setExpiresAt(res.expiresAt);
  };

  const handleSetPin = async (e: React.FormEvent) => {
    e.preventDefault();
    setPinMsg(null);
    try {
      await apiRequest('/api/remote/shell-pin', {
        method: 'POST',
        body: JSON.stringify(hasShellPin ? { pin, oldPin } : { pin }),
      });
      setOldPin('');
      setPin('');
      setPinMsg('Đã lưu Shell PIN bảo vệ Terminal từ xa.');
      await onRefreshState();
    } catch (err: unknown) {
      setPinMsg(err instanceof Error ? err.message : 'Lỗi lưu PIN');
    }
  };

  const handleRevoke = async (deviceId: string) => {
    await apiRequest(`/api/remote/devices/${deviceId}/revoke`, { method: 'POST' });
    await onRefreshState();
  };

  return (
    <div className="h-full overflow-y-auto p-4 sm:p-6 max-w-4xl mx-auto space-y-6">
      <div>
        <h1 className="text-lg font-bold text-slate-100">
          Ghép nối iPhone (PWA) & Bảo mật Truy cập Từ xa
        </h1>
        <p className="text-xs text-slate-400">
          Quét mã QR từ iPhone Safari, bấm "Thêm vào MH chính" (Add to Home Screen). Hỗ trợ Port Forwarding, Caddy HTTPS, Tailscale và Cloudflare Tunnel.
        </p>
      </div>

      {/* Remote URL & Port */}
      <section className="rounded-2xl bg-hub-panel border border-hub-border p-4 grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
        <label className="sm:col-span-2 space-y-1">
          <span className="text-slate-400">URL công khai (Domain HTTPS / Tailscale / IP:Port)</span>
          <input
            value={settings.remotePublicUrl}
            onChange={(e) => void onUpdateSettings({ remotePublicUrl: e.target.value })}
            placeholder="VD: https://hub.tenmien.com hoặc http://192.168.1.10:4789"
            className="w-full rounded-lg bg-hub-bg border border-hub-border px-3 py-1.5 text-slate-100"
          />
        </label>
        <label className="space-y-1">
          <span className="text-slate-400">Cổng Daemon (Remote Port)</span>
          <input
            type="number"
            value={settings.remotePort}
            onChange={(e) => void onUpdateSettings({ remotePort: Number(e.target.value) })}
            className="w-full rounded-lg bg-hub-bg border border-hub-border px-3 py-1.5 text-slate-100"
          />
        </label>
      </section>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* QR Generator */}
        <section className="rounded-2xl bg-hub-panel border border-hub-border p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-100 flex items-center gap-1.5">
              <QrCode className="w-4 h-4 text-blue-400" /> Mã QR Ghép nối 1 lần
            </h2>
            <button
              type="button"
              onClick={() => void handleGenerateQr()}
              className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium"
            >
              Tạo mã QR mới
            </button>
          </div>

          {qrSvg ? (
            <div className="flex flex-col items-center space-y-2">
              <div
                className="bg-white p-3 rounded-xl"
                dangerouslySetInnerHTML={{ __html: qrSvg }}
              />
              <p className="text-[11px] text-slate-400 text-center break-all">{pairingUrl}</p>
              {expiresAt && (
                <p className="text-[10px] text-amber-300">
                  Hết hạn lúc {new Date(expiresAt).toLocaleTimeString('vi-VN')} (dùng 1 lần)
                </p>
              )}
            </div>
          ) : (
            <p className="text-xs text-slate-400">
              Nhấn &ldquo;Tạo mã QR mới&rdquo; để cấp phiên JWT có chữ ký cho iPhone.
            </p>
          )}
        </section>

        {/* Separate Shell PIN */}
        <section className="rounded-2xl bg-hub-panel border border-hub-border p-4 space-y-3">
          <h2 className="text-sm font-semibold text-slate-100 flex items-center gap-1.5">
            <KeyRound className="w-4 h-4 text-amber-400" /> Khóa Shell PIN (Bảo vệ PTY từ xa)
          </h2>
          <p className="text-xs text-slate-400 leading-relaxed">
            Ngay cả khi đã ghép nối QR, thiết bị từ xa bắt buộc phải nhập riêng Shell PIN này mới được gửi lệnh trực tiếp vào Terminal của agent.
          </p>
          <div className="text-xs">
            Trạng thái:{' '}
            <span className={hasShellPin ? 'text-emerald-400 font-semibold' : 'text-rose-400'}>
              {hasShellPin ? 'Đã bật bảo vệ Shell PIN' : 'Chưa thiết lập'}
            </span>
          </div>
          <form onSubmit={handleSetPin} className="space-y-2">
            {hasShellPin && (
              <input
                type="password"
                inputMode="numeric"
                value={oldPin}
                onChange={(e) => setOldPin(e.target.value)}
                placeholder="Nhập Shell PIN cũ để xác nhận"
                className="w-full rounded-lg bg-hub-bg border border-hub-border px-3 py-1.5 text-xs text-slate-100"
                required
              />
            )}
            <div className="flex gap-2">
              <input
                type="password"
                inputMode="numeric"
                pattern="\d{6,32}"
                value={pin}
                onChange={(e) => setPin(e.target.value)}
                placeholder="Nhập PIN mới (tối thiểu 6 chữ số)"
                className="flex-1 rounded-lg bg-hub-bg border border-hub-border px-3 py-1.5 text-xs text-slate-100"
                minLength={6}
                required
              />
              <button
                type="submit"
                className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-black text-xs font-semibold"
              >
                Lưu PIN
              </button>
            </div>
          </form>
          {pinMsg && <p className="text-xs text-emerald-300">{pinMsg}</p>}
        </section>
      </div>

      {/* Web Push Notifications (iOS 16.4+ PWA) */}
      <section className="rounded-2xl bg-hub-panel border border-hub-border p-4 space-y-2.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-100 flex items-center gap-1.5">
              <Bell className="w-4 h-4 text-blue-400" /> Thông báo Đẩy (Web Push cho iPhone PWA)
            </h2>
            <p className="text-slate-400 mt-0.5">
              Nhận thông báo khi có thẻ duyệt mới hoặc khi Executor hoàn tất / lỗi task (iOS 16.4+ yêu cầu đã bấm &ldquo;Thêm vào MH chính&rdquo;).
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleEnablePush()}
              className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium"
            >
              Bật thông báo đẩy
            </button>
            <button
              type="button"
              onClick={() => void handleTestPush()}
              className="px-3 py-1.5 rounded-lg bg-hub-card hover:bg-hub-border border border-hub-border text-slate-200 text-xs font-medium"
            >
              Gửi thử thông báo
            </button>
          </div>
        </div>
        {pushMsg && <p className="text-emerald-300">{pushMsg}</p>}
      </section>

      {/* Paired Devices */}
      <section className="rounded-2xl bg-hub-panel border border-hub-border p-4 space-y-3">
        <h2 className="text-sm font-semibold text-slate-100 flex items-center gap-1.5">
          <Smartphone className="w-4 h-4 text-emerald-400" /> Thiết bị đã ghép nối ({devices.length})
        </h2>
        {devices.length === 0 ? (
          <p className="text-xs text-slate-500 italic">Chưa có thiết bị từ xa nào được ghép nối.</p>
        ) : (
          <div className="space-y-2">
            {devices.map((d) => (
              <div
                key={d.id}
                className="flex items-center justify-between gap-2 rounded-xl bg-hub-card border border-hub-border px-3 py-2 text-xs"
              >
                <div className="min-w-0">
                  <div className="font-medium text-slate-100 flex items-center gap-2">
                    <span>{d.name}</span>
                    {d.revoked ? (
                      <span className="px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 text-[10px]">
                        Đã thu hồi
                      </span>
                    ) : (
                      <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 text-[10px] flex items-center gap-0.5">
                        <Shield className="w-2.5 h-2.5" /> Hợp lệ
                      </span>
                    )}
                  </div>
                  <div className="text-[10px] text-slate-400 truncate">
                    Ghép nối: {new Date(d.createdAt).toLocaleString('vi-VN')}
                  </div>
                </div>
                {!d.revoked && (
                  <button
                    type="button"
                    onClick={() => void handleRevoke(d.id)}
                    className="px-2.5 py-1 rounded-lg bg-rose-600/20 hover:bg-rose-600/30 border border-rose-500/40 text-rose-300 flex items-center gap-1"
                  >
                    <Trash2 className="w-3 h-3" /> Thu hồi
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
