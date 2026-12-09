import { useState } from 'react';
import { useSession } from '../../hooks/useSession';
import type { View } from '../../types';
import { useUserData } from '../../hooks/useUserData';
import { useTheme } from '../../hooks/useTheme';
import Icon from '../common/Icon';
import { clearCachedUserData } from '../../lib/storage';

interface SidebarProps {
  currentView: View;
  onNavigate: (view: View) => void;
}

const themeIcons: Record<string, string> = {
  system: 'monitor',
  light: 'sun',
  dark: 'moon',
};

const themeLabels: Record<string, string> = {
  system: 'System',
  light: 'Light',
  dark: 'Dark',
};

const syncLabels: Record<string, string> = {
  saved: 'Synced',
  saving: 'Saving...',
  error: 'Sync error',
  offline: 'Offline',
  conflict: 'Not saved — conflict',
};

export default function Sidebar({ currentView, onNavigate }: SidebarProps) {
  const { data, activeProject, library, switchProject, syncStatus, backendStatus, visibleProjects } = useUserData();
  const { preference, cycle } = useTheme();
  const { account, signOut } = useSession();
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);

  // Thesis Workshop: the study is home, meetings are where it gets talked through.
  // The Workbench is off the menu (Reading Memory, Dec 9): ThreadNotes' visible job is
  // the Thesis Workshop. /workbench still works for anyone who goes there directly.
  const navItems: { icon: string; label: string; view: View; badge?: string }[] = [
    { icon: 'orbit', label: 'My study', view: { name: 'my-study' } },
    { icon: 'notebook', label: 'Meetings', view: { name: 'meetings' } },
    {
      icon: 'book-open',
      label: 'Sources',
      view: { name: 'library' },
      badge: library.length > 0 ? String(library.length) : undefined,
    },
    { icon: 'search', label: 'Search', view: { name: 'search' } },
  ];

  // Still here, out of the way: threads are labels now, and abandoned studies
  // live in the archive at the foot of Studies.
  const moreItems: { icon: string; label: string; view: View }[] = [
    { icon: 'clipboard', label: 'Threads', view: { name: 'questions' } },
    { icon: 'package', label: 'Studies & archive', view: { name: 'studies' } },
  ];

  const handleSwitchProject = (projectId: string) => {
    switchProject(projectId);
    setProjectMenuOpen(false);
    onNavigate({ name: 'my-study' });
  };

  return (
    <div className="sidebar" id="app-sidebar">
      <div className="sidebar-brand">
        <div className="sidebar-brand-title">ThreadNotes</div>
      </div>

      {/* Project switcher */}
      <div className="project-switcher">
        <button
          className="project-switcher-trigger"
          onClick={() => setProjectMenuOpen((o) => !o)}
          aria-expanded={projectMenuOpen}
        >
          <span
            className="project-switcher-dot"
            style={{ background: activeProject.color }}
          />
          <span className="project-switcher-name">{activeProject.name}</span>
          <span className="project-switcher-chevron">
            <Icon name={projectMenuOpen ? 'chevron-up' : 'chevron-down'} size={12} />
          </span>
        </button>

        {projectMenuOpen && (
          <div className="project-switcher-menu">
            {visibleProjects.map((project) => (
              <button
                key={project.id}
                className={`project-switcher-item ${project.id === data.activeProjectId ? 'active' : ''}`}
                onClick={() => handleSwitchProject(project.id)}
              >
                <span
                  className="project-switcher-dot"
                  style={{ background: project.color }}
                />
                <span className="project-switcher-item-name">{project.name}</span>
                {project.id === data.activeProjectId && (
                  <Icon name="check" size={12} />
                )}
              </button>
            ))}
            <div className="project-switcher-divider" />
            <button
              className="project-switcher-manage"
              onClick={() => {
                setProjectMenuOpen(false);
                onNavigate({ name: 'manage-projects' });
              }}
            >
              <Icon name="settings" size={13} />
              Manage projects
            </button>
          </div>
        )}
      </div>

      <nav className="sidebar-nav" aria-label="Main">
        {navItems.map((item) => (
          <button
            key={item.label}
            className={`sidebar-nav-item ${currentView.name === item.view.name ? 'active' : ''}`}
            onClick={() => onNavigate(item.view)}
          >
            <span className="sidebar-nav-icon">
              <Icon name={item.icon} size={15} />
            </span>
            {item.label}
            {item.badge && (
              <span className="sidebar-nav-badge">{item.badge}</span>
            )}
          </button>
        ))}
      </nav>

      <nav className="sidebar-nav sidebar-nav-more" aria-label="More">
        {moreItems.map((item) => (
          <button
            key={item.label}
            className={`sidebar-nav-item ${currentView.name === item.view.name ? 'active' : ''}`}
            onClick={() => onNavigate(item.view)}
          >
            <span className="sidebar-nav-icon">
              <Icon name={item.icon} size={14} />
            </span>
            {item.label}
          </button>
        ))}
      </nav>

      <div className="sidebar-footer">
        {backendStatus !== 'unknown' && (
          <div className="sync-indicator" role="status" aria-live="polite">
            <span className={`sync-dot ${syncStatus}`} />
            {syncLabels[syncStatus]}
          </div>
        )}
        <button
          className="theme-toggle"
          onClick={cycle}
          aria-label={`Theme: ${themeLabels[preference]}. Activate to change.`}
        >
          <span className="theme-toggle-icon">
            <Icon name={themeIcons[preference]} size={14} />
          </span>
          <span className="theme-toggle-label">{themeLabels[preference]}</span>
        </button>
        <button
          className={`sidebar-nav-item ${currentView.name === 'settings' ? 'active' : ''}`}
          onClick={() => onNavigate({ name: 'settings' })}
        >
          <span className="sidebar-nav-icon">
            <Icon name="settings" size={15} />
          </span>
          Settings
        </button>
        <button
          className={`sidebar-nav-item ${currentView.name === 'accounts' ? 'active' : ''}`}
          onClick={() => onNavigate({ name: 'accounts' })}
        >
          <span className="sidebar-nav-icon">
            <Icon name="user" size={15} />
          </span>
          Account
        </button>
        <button
          type="button"
          className="sidebar-version"
          onClick={() => onNavigate({ name: 'changelog' })}
          title={`Build ${__APP_VERSION__} — see what changed`}
        >
          v{__APP_SEMVER__} · What's new
        </button>
        {account && (
          <div className="sidebar-user">
            <span className="sidebar-user-email">
              {account.email}
            </span>
            <button
              className="sidebar-signout"
              onClick={async () => {
                // Drop both caches before signing out, so the next account on
                // this device cannot be served this user's research data.
                await clearCachedUserData();
                await signOut();
              }}
            >
              Sign out
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
