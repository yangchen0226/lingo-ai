import React, { Suspense, lazy } from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import './styles.css';

const AdminApp = lazy(() => import('./admin/AdminApp'));

function isAdminEntry(): boolean {
  if (typeof window === 'undefined') return false;
  const pathname = window.location.pathname || '/';
  if (pathname === '/admin' || pathname.startsWith('/admin/')) return true;
  const hostname = window.location.hostname || '';
  if (hostname.startsWith('admin.')) return true;
  return false;
}

function RootRouter() {
  if (isAdminEntry()) {
    return (
      <Suspense
        fallback={
          <div
            style={{
              minHeight: '100dvh',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: '#F8FAFC',
              color: '#64748B',
              fontSize: 14,
              fontFamily:
                '-apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif'
            }}
          >
            正在加载灵果管理后台...
          </div>
        }
      >
        <AdminApp />
      </Suspense>
    );
  }
  return <App />;
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <RootRouter />
  </React.StrictMode>
);
