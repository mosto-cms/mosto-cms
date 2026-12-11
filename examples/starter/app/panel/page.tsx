/**
 * A host app's own page with the admin mounted inside it (the `embedded`
 * layout): the host keeps its header and menu, the admin fills the content
 * area. Here a fake shop panel, opened on the shop's products.
 */
import { createAdminPage } from '@mosto-cms/next/admin';

import { cms } from '../../mosto-cms.config';

export const metadata = { title: 'Shop panel', robots: { index: false, follow: false } };

const EmbeddedAdmin = createAdminPage(cms, { layout: 'embedded', collection: 'shop' });

const nav = ['Orders', 'Products', 'Customers', 'Settings'];

export default function PanelPage(props: { searchParams?: Promise<Record<string, string | string[] | undefined>> }) {
  return (
    <div style={{ display: 'grid', gridTemplateRows: '56px minmax(0, 1fr)', height: '100dvh', background: '#eef1f4', color: '#17202a' }}>
      <header style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '0 20px', background: '#17202a', color: '#fff' }}>
        <strong>Shop panel</strong>
        <span style={{ opacity: 0.7, fontSize: 14 }}>The host app’s own header</span>
      </header>
      <div className="panel-body" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 200px) minmax(0, 1fr)', minHeight: 0 }}>
        <nav aria-label="Panel" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 4, borderRight: '1px solid #d5dbe1' }}>
          {nav.map((item) => (
            <span key={item} style={{ padding: '8px 10px', borderRadius: 6, background: item === 'Products' ? '#dde3ea' : undefined, fontWeight: item === 'Products' ? 600 : 400 }}>
              {item}
            </span>
          ))}
        </nav>
        <main style={{ minHeight: 0, padding: 12 }}>
          <div data-testid="panel-slot" style={{ height: '100%', borderRadius: 10, overflow: 'hidden', border: '1px solid #d5dbe1' }}>
            <EmbeddedAdmin {...props} />
          </div>
        </main>
      </div>
      <style>{'@media (max-width: 820px) { .panel-body { grid-template-columns: minmax(0, 1fr) !important; } .panel-body > nav { display: none !important; } }'}</style>
    </div>
  );
}
