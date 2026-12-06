import { useSession } from '../hooks/useSession';

export default function AccountsView() {
  const { account } = useSession();

  return (
    <div className="main-inner">
      <div className="view-header">
        <div className="view-header-label">Account</div>
        <h1 className="view-header-title">Your Account</h1>
      </div>

      <div className="settings-section">
        <h2 className="settings-section-title">Profile</h2>
        <div className="settings-card">
          <div className="settings-row">
            <span className="settings-label">Email</span>
            <span className="settings-value">
              {account?.email ?? '—'}
            </span>
          </div>
          <div className="settings-row">
            <span className="settings-label">User ID</span>
            <span className="settings-value settings-value--mono">{account?.id ?? '—'}</span>
          </div>
        </div>
      </div>
    </div>
  );
}
