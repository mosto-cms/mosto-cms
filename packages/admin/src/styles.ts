/**
 * The admin's stylesheet: one scoped string, no CSS framework and no web
 * fonts. Editorial and calm: ink on cream, generous space, one wine accent.
 * Every rule is scoped to `.mc-` classes, so the site's own styles never
 * leak into the admin and the admin's never leak into the page around it.
 * `.mc-fullscreen` covers the whole viewport; `.mc-embedded` fills the box a
 * host app puts it in (no fixed positioning, its own stacking context).
 */
export const ADMIN_CSS = `
.mc-root{--ink:#1a1714;--ink-2:#3d3730;--muted:#665e53;--line:#e3dbcc;--line-2:#d3c9b6;--cream:#f2ece0;--paper:#faf7f1;--white:#fffdf9;--accent:#8f2437;--accent-soft:#f6e7e8;--ok:#2d6a4f;--warn-bg:#fbefdf;--warn:#6f3a09;--danger:#9b2226;--danger-bg:#fbeaea;--focus:#8f2437;
  --serif:"Iowan Old Style","Palatino Linotype",Palatino,"Book Antiqua",Georgia,serif;
  --sans:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
  display:flex;flex-direction:column;background:var(--paper);color:var(--ink);font:15px/1.55 var(--sans);-webkit-font-smoothing:antialiased;text-align:left;overflow:hidden}
.mc-fullscreen{position:fixed;inset:0;z-index:2147483000}
.mc-embedded{position:relative;width:100%;height:100%;min-height:480px;isolation:isolate}
.mc-embedded .mc-toast-zone{position:absolute}
.mc-root :where(*,*::before,*::after){box-sizing:border-box}
.mc-root :where(h1,h2,h3,p){margin:0}
.mc-root :where(button,input,textarea,select){font:inherit;color:inherit}
.mc-root :where(:focus){outline:none}
.mc-root :focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.mc-sr{position:absolute!important;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.mc-serif{font-family:var(--serif);font-weight:500;letter-spacing:-.005em}
.mc-muted{color:var(--muted)}
.mc-small{font-size:13px}

/* buttons */
.mc-btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:40px;padding:8px 16px;border-radius:6px;border:1px solid var(--line-2);background:var(--white);color:var(--ink);font-weight:500;cursor:pointer;white-space:nowrap;text-decoration:none;transition:background .15s,border-color .15s}
.mc-btn:hover{border-color:var(--ink-2)}
.mc-btn:disabled{opacity:.45;cursor:not-allowed}
.mc-btn-primary{background:var(--ink);border-color:var(--ink);color:var(--cream)}
.mc-btn-primary:hover{background:#000;border-color:#000}
.mc-btn-primary:disabled{background:var(--cream);border-color:var(--line-2);color:var(--muted);opacity:1}
.mc-btn-quiet{border-color:transparent;background:transparent;color:var(--ink-2);padding:8px 10px}
.mc-btn-quiet:hover{border-color:transparent;background:var(--cream)}
.mc-btn-danger{color:var(--danger)}
.mc-btn-small{min-height:32px;padding:4px 10px;font-size:13px}
.mc-badge{display:inline-flex;min-width:20px;height:20px;padding:0 6px;align-items:center;justify-content:center;border-radius:999px;background:var(--accent);color:#fff;font-size:12px;font-weight:600}
.mc-link{color:inherit;text-decoration:underline;text-underline-offset:3px;text-decoration-color:var(--line-2)}
.mc-link:hover{text-decoration-color:currentColor}

/* header */
.mc-header{display:flex;align-items:center;gap:24px;padding:12px 24px;border-bottom:1px solid var(--line);background:var(--paper);flex:none}
.mc-brand{display:flex;flex-direction:column;min-width:0}
.mc-brand-name{font-family:var(--serif);font-size:20px;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:32vw}
.mc-brand-sub{font-size:12px;color:var(--muted);letter-spacing:.04em;text-transform:uppercase}
.mc-tabs{display:flex;gap:4px;margin:0 auto 0 8px}
.mc-tab{position:relative;border:0;background:transparent;padding:10px 12px;cursor:pointer;color:var(--muted);font-weight:500;border-radius:6px}
.mc-tab:hover{color:var(--ink);background:var(--cream)}
.mc-tab[aria-selected="true"]{color:var(--ink)}
.mc-tab[aria-selected="true"]::after{content:"";position:absolute;left:12px;right:12px;bottom:2px;height:2px;background:var(--ink);border-radius:2px}
.mc-actions{display:flex;align-items:center;gap:8px;margin-left:auto}
.mc-pending{font-size:13px;color:var(--accent);font-weight:500;white-space:nowrap}
.mc-avatar{width:40px;height:40px;border-radius:999px;border:1px solid var(--line-2);background:var(--cream);font-weight:600;cursor:pointer;display:inline-flex;align-items:center;justify-content:center}
.mc-menu-wrap{position:relative}
.mc-menu{position:absolute;right:0;top:48px;width:280px;background:var(--white);border:1px solid var(--line);border-radius:10px;box-shadow:0 12px 40px rgba(26,23,20,.12);padding:16px;z-index:5;display:flex;flex-direction:column;gap:14px}
.mc-menu-section{display:flex;flex-direction:column;gap:6px}
.mc-menu-label{font-size:12px;color:var(--muted);letter-spacing:.04em;text-transform:uppercase}
.mc-seg{display:flex;border:1px solid var(--line-2);border-radius:6px;overflow:hidden}
.mc-seg button{flex:1;border:0;background:transparent;padding:8px;cursor:pointer}
.mc-seg button[aria-pressed="true"]{background:var(--ink);color:var(--cream)}

/* main areas */
.mc-main{flex:1;min-height:0;display:flex;position:relative}
.mc-visual{flex:1;display:grid;grid-template-columns:minmax(0,1fr) 400px;min-height:0}
.mc-stage{display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--cream)}
.mc-toolbar{display:flex;align-items:center;gap:8px;padding:10px 16px;flex:none;flex-wrap:wrap}
.mc-toolbar select{min-height:36px;border:1px solid var(--line-2);border-radius:6px;background:var(--white);padding:4px 8px;max-width:240px}
.mc-frame-wrap{flex:1;min-height:0;padding:0 16px 16px;display:flex;justify-content:center}
.mc-frame{width:100%;height:100%;border:1px solid var(--line);border-radius:8px;background:#fff;box-shadow:0 1px 2px rgba(26,23,20,.06),0 8px 30px rgba(26,23,20,.06);transition:max-width .25s}
.mc-frame-phone{max-width:390px}
.mc-panel{border-left:1px solid var(--line);background:var(--paper);overflow:auto;padding:28px 28px 40px;display:flex;flex-direction:column;gap:20px;min-height:0}
.mc-panel-empty{display:flex;flex-direction:column;gap:10px;margin-top:24px}
.mc-panel-empty h2{font-family:var(--serif);font-size:24px;line-height:1.25;font-weight:500}
.mc-sheet-handle{display:none}
.mc-hint{display:none}
.mc-modes{display:flex;border:1px solid var(--line-2);border-radius:999px;padding:2px;background:var(--white);gap:2px}
.mc-modes button{border:0;background:transparent;border-radius:999px;padding:6px 14px;cursor:pointer;font:inherit;font-size:14px;color:var(--ink);display:inline-flex;align-items:center;gap:6px}
.mc-modes button[aria-pressed="true"]{background:var(--ink);color:var(--cream)}
.mc-modes button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.mc-kbd{display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 4px;border:1px solid var(--line-2);border-radius:4px;font-size:11px;line-height:1;color:var(--muted);font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.mc-tip{margin-top:12px;font-size:13px}

/* fields */
.mc-eyebrow{font-size:12px;color:var(--muted);letter-spacing:.05em;text-transform:uppercase}
.mc-field{display:flex;flex-direction:column;gap:8px}
.mc-field-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px}
.mc-label{font-weight:600;font-size:14px}
.mc-desc{font-size:13px;color:var(--muted)}
.mc-input,.mc-textarea{width:100%;border:1px solid var(--line-2);border-radius:6px;background:var(--white);padding:10px 12px;font-size:16px;line-height:1.45;transition:border-color .15s,box-shadow .15s}
.mc-textarea{resize:vertical;min-height:88px}
.mc-input:focus,.mc-textarea:focus{border-color:var(--ink);box-shadow:0 0 0 3px rgba(143,36,55,.18)}
.mc-input:focus-visible,.mc-textarea:focus-visible{outline:none}
.mc-input[aria-invalid="true"],.mc-textarea[aria-invalid="true"]{border-color:var(--danger)}
.mc-count{font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.mc-count-over{color:var(--danger);font-weight:600}
.mc-field-error{font-size:13px;color:var(--danger)}
.mc-dirty{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--accent);font-weight:500}
.mc-dirty::before{content:"";width:6px;height:6px;border-radius:99px;background:var(--accent)}
.mc-locale{display:inline-flex;align-items:center;justify-content:center;min-width:28px;height:20px;padding:0 6px;border-radius:4px;background:var(--cream);border:1px solid var(--line);font-size:11px;font-weight:600;letter-spacing:.05em;color:var(--ink-2)}
.mc-media{display:flex;flex-direction:column;gap:10px}
.mc-thumb{width:100%;aspect-ratio:16/10;object-fit:cover;border-radius:6px;border:1px solid var(--line);background:var(--cream);display:block}
.mc-thumb-empty{display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:13px}
.mc-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.mc-list{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;list-style:none}
.mc-list-item{display:flex;gap:6px;align-items:center}
.mc-list-item .mc-input{flex:1}
.mc-icon-btn{width:36px;height:36px;display:inline-flex;align-items:center;justify-content:center;border:1px solid var(--line-2);border-radius:6px;background:var(--white);cursor:pointer;flex:none;font-size:15px;line-height:1}
.mc-icon-btn:disabled{opacity:.35;cursor:not-allowed}
.mc-gallery{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:12px;margin:0;padding:0;list-style:none}
.mc-gallery-item{display:flex;flex-direction:column;gap:6px}
.mc-gallery-item .mc-thumb{aspect-ratio:1}
.mc-progress{font-size:13px;color:var(--muted)}
details.mc-details summary{cursor:pointer;font-size:13px;color:var(--muted)}
.mc-siblings{display:flex;flex-direction:column;gap:18px;padding-top:18px;border-top:1px solid var(--line)}

/* notices */
.mc-notice{display:flex;flex-direction:column;gap:10px;padding:14px 16px;border-radius:8px;background:var(--warn-bg);color:var(--warn);font-size:14px}
.mc-notice-error{background:var(--danger-bg);color:var(--danger)}
.mc-notice .mc-row{gap:8px}
.mc-toast-zone{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:10;display:flex;flex-direction:column;gap:8px;align-items:center;pointer-events:none;width:min(560px,calc(100vw - 32px))}
.mc-toast{pointer-events:auto;background:var(--ink);color:var(--cream);border-radius:8px;padding:12px 16px;font-size:14px;box-shadow:0 8px 30px rgba(0,0,0,.18)}

/* forms mode */
.mc-forms{flex:1;display:grid;grid-template-columns:280px minmax(0,1fr);min-height:0}
.mc-nav{border-right:1px solid var(--line);overflow:auto;padding:24px 16px;display:flex;flex-direction:column;gap:20px;background:var(--paper)}
.mc-nav-group{display:flex;flex-direction:column;gap:2px}
.mc-nav-title{font-size:12px;color:var(--muted);letter-spacing:.05em;text-transform:uppercase;padding:0 10px 6px}
.mc-nav-item{display:flex;justify-content:space-between;gap:8px;text-align:left;border:0;background:transparent;padding:9px 10px;border-radius:6px;cursor:pointer;color:var(--ink-2)}
.mc-nav-item:hover{background:var(--cream)}
.mc-nav-item[aria-current="true"]{background:var(--cream);color:var(--ink);font-weight:600}
.mc-nav-sub{padding-left:12px;border-left:1px solid var(--line);margin-left:12px;display:flex;flex-direction:column;gap:2px}
.mc-content{overflow:auto;padding:40px 48px 120px}
.mc-content-inner{max-width:960px;margin:0 auto;display:flex;flex-direction:column;gap:32px}
.mc-page-title{font-family:var(--serif);font-size:32px;line-height:1.15;font-weight:500}
.mc-form-row{display:grid;gap:20px;padding-top:24px;border-top:1px solid var(--line)}
.mc-form-row:first-child{border-top:0;padding-top:0}
.mc-cols{display:grid;gap:20px;grid-template-columns:repeat(var(--cols,1),minmax(0,1fr))}

/* record collections: list view */
.mc-records[hidden]{display:none}
.mc-content.mc-content-records{padding-bottom:0}
.mc-content-records .mc-records-inner{padding-bottom:64px}
.mc-records-inner{max-width:1200px;gap:24px}
.mc-records-head{display:flex;flex-direction:column;gap:8px}
.mc-records-title{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;flex-wrap:wrap}
.mc-records-count{font-size:14px;color:var(--muted);margin-top:6px}
.mc-records-tools{display:flex;flex-direction:column;gap:16px}
.mc-search{max-width:440px}
.mc-filters{display:flex;flex-wrap:wrap;gap:16px 28px;align-items:flex-start}
.mc-filter{display:flex;flex-direction:column;gap:6px;border:0;padding:0;margin:0;min-width:0}
.mc-filter-label{font-size:14px;font-weight:600;color:var(--ink-2);padding:0}
.mc-chips{display:flex;flex-wrap:wrap;gap:6px}
.mc-chip{min-height:36px;padding:6px 14px;border-radius:999px;border:1px solid var(--line-2);background:var(--white);cursor:pointer;font-size:14px}
.mc-chip:hover{border-color:var(--ink-2)}
.mc-chip[aria-pressed="true"]{background:var(--ink);border-color:var(--ink);color:var(--cream)}
.mc-input-small{min-height:40px;padding:7px 10px;font-size:15px;width:auto;max-width:180px}
.mc-select{width:100%;border:1px solid var(--line-2);border-radius:6px;background:var(--white);padding:9px 12px;font-size:16px;min-height:44px}
.mc-select.mc-input-small{max-width:240px;min-height:40px;font-size:15px}
.mc-table-wrap{overflow-x:auto;border:1px solid var(--line);border-radius:10px;background:var(--white);-webkit-overflow-scrolling:touch}
.mc-table-wrap[aria-busy="true"]{opacity:.6}
.mc-table{width:100%;border-collapse:separate;border-spacing:0;font-size:15px}
.mc-table th{text-align:left;font-weight:600;font-size:14px;color:var(--muted);padding:10px 14px;border-bottom:1px solid var(--line);white-space:nowrap;background:var(--paper)}
.mc-table td{padding:10px 14px;border-bottom:1px solid var(--line);vertical-align:middle;max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;background:var(--white)}
.mc-table tbody tr:last-child td{border-bottom:0}
.mc-tr{cursor:pointer}
.mc-tr:hover td{background:var(--paper)}
.mc-table [data-sticky]{position:sticky;left:0;z-index:1}
.mc-table th[data-sticky]{z-index:2}
.mc-table-lead-image [data-sticky="2"]{left:76px;box-shadow:1px 0 0 var(--line)}
.mc-table:not(.mc-table-lead-image) [data-sticky="1"]{box-shadow:1px 0 0 var(--line)}
.mc-col-image{width:76px;min-width:76px;max-width:76px}
.mc-num{text-align:right;font-variant-numeric:tabular-nums}
.mc-cell-thumb{width:48px;height:36px;object-fit:cover;border-radius:4px;border:1px solid var(--line);display:block;background:var(--cream)}
.mc-open{border:0;background:transparent;padding:0;font:inherit;color:inherit;cursor:pointer;text-align:left;font-weight:600;max-width:100%;overflow:hidden;text-overflow:ellipsis;display:block}
.mc-open:hover{text-decoration:underline;text-underline-offset:3px}
.mc-sort{border:0;background:transparent;padding:0;font:inherit;color:inherit;cursor:pointer;display:inline-flex;gap:6px;align-items:center}
.mc-sort:hover{color:var(--ink)}
.mc-sort-mark{font-size:14px;color:var(--ink-2)}
.mc-pill{display:inline-flex;align-items:center;gap:6px;min-height:30px;padding:3px 12px;border-radius:999px;border:1px solid var(--line-2);background:var(--cream);color:var(--ink-2);font-size:14px;font-weight:500;white-space:nowrap}
.mc-pill-on{background:#e6f2ec;border-color:#b7d8c6;color:var(--ok)}
.mc-pill-switch{cursor:pointer}
.mc-pill-switch:hover{border-color:var(--ink-2)}
.mc-pill-switch:disabled{opacity:.6;cursor:progress}
.mc-pill-dot{width:8px;height:8px;border-radius:99px;background:currentColor;opacity:.75}
/* record collections: selection and bulk changes */
.mc-col-check{width:46px;min-width:46px;max-width:46px;padding:0 0 0 14px!important}
.mc-check{width:20px;height:20px;margin:0;vertical-align:middle;accent-color:var(--ink);cursor:pointer}
.mc-check:disabled{cursor:not-allowed;opacity:.4}
.mc-table-select [data-sticky="1"]{left:46px}
.mc-table-select.mc-table-lead-image [data-sticky="2"]{left:122px}
.mc-tr-selected td{background:#f4eee3}
.mc-tr-locked .mc-open{font-weight:500;color:var(--ink-2)}
.mc-lock{display:inline-flex;vertical-align:-2px;margin-right:6px;color:var(--muted);flex:none}
.mc-col-link{width:48px;min-width:48px;text-align:center}
.mc-view-link{display:inline-flex;align-items:center;justify-content:center;min-width:36px;min-height:36px;border-radius:6px;color:var(--ink-2);text-decoration:none;font-size:17px}
.mc-view-link:hover{background:var(--cream);color:var(--ink)}
.mc-bulkbar{position:sticky;top:0;z-index:3;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px 16px;padding:10px 14px;border:1px solid var(--ink-2);border-radius:10px;background:var(--white);box-shadow:0 6px 20px rgba(26,23,20,.08)}
.mc-bulkbar-count{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:15px}
.mc-bulkbar-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;flex:1;justify-content:flex-end}
.mc-bulkbar-progress{display:inline-flex;gap:6px;align-items:center;font-size:14px;color:var(--muted)}
.mc-bulkbar .mc-btn-small{min-height:36px;font-size:14px}
.mc-bulkfield{display:inline-flex;gap:6px;align-items:center}
.mc-bulkfield .mc-select.mc-input-small{min-height:36px;font-size:14px;padding:4px 8px;max-width:230px}
.mc-bulk-failures{margin:0;padding-left:20px;display:flex;flex-direction:column;gap:4px}
.mc-notice-ok{background:#e6f2ec;color:var(--ok)}
.mc-records-empty{display:flex;flex-direction:column;gap:12px;align-items:flex-start;padding:24px 0;color:var(--muted);font-size:15px}
.mc-phone-only{display:none}

/* record collections: form */
.mc-record-form{max-width:760px}
.mc-record-fields{display:flex;flex-direction:column;gap:26px}
.mc-required{color:var(--accent)}
.mc-input:disabled,.mc-textarea:disabled,.mc-select:disabled{background:var(--cream);color:var(--muted);cursor:not-allowed}
.mc-input[readonly]{background:var(--cream);color:var(--ink-2)}
.mc-input-number{max-width:240px}
.mc-input-date{max-width:280px}
.mc-record-field .mc-count{font-size:14px}
.mc-record-field .mc-field-error{font-size:14px}
.mc-switch{display:inline-flex;align-items:center;gap:10px;border:0;background:transparent;padding:4px 0;cursor:pointer;font-size:15px;align-self:flex-start;min-height:40px}
.mc-switch-track{width:44px;height:26px;border-radius:99px;background:var(--line-2);position:relative;transition:background .15s;flex:none}
.mc-switch-thumb{position:absolute;top:3px;left:3px;width:20px;height:20px;border-radius:99px;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.2);transition:transform .15s}
.mc-switch[aria-checked="true"] .mc-switch-track{background:var(--ok)}
.mc-switch[aria-checked="true"] .mc-switch-thumb{transform:translateX(18px)}
.mc-switch:disabled{opacity:.5;cursor:not-allowed}
.mc-form-actions{position:sticky;bottom:0;z-index:2;display:flex;gap:8px;flex-wrap:wrap;align-items:center;padding:14px 0 calc(14px + env(safe-area-inset-bottom));margin-top:8px;background:var(--paper);border-top:1px solid var(--line)}
.mc-push{margin-left:auto}
.mc-btn-solid-danger{background:var(--danger);border-color:var(--danger);color:#fff}
.mc-btn-solid-danger:hover{background:#7d1b1e;border-color:#7d1b1e}
.mc-picker{display:flex;flex-direction:column;gap:8px}
.mc-picker-current{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-height:48px;padding:6px 6px 6px 12px;border:1px solid var(--line-2);border-radius:6px;background:var(--white)}
.mc-picker-value{flex:1;min-width:0;font-size:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mc-picker-pop{display:flex;flex-direction:column;gap:6px;padding:10px;border:1px solid var(--line);border-radius:8px;background:var(--white);box-shadow:0 8px 30px rgba(26,23,20,.08)}
.mc-options{list-style:none;margin:0;padding:0;max-height:260px;overflow:auto;display:flex;flex-direction:column}
.mc-options li{padding:10px 12px;font-size:15px;border-radius:6px}
.mc-option{cursor:pointer}
.mc-option:hover,.mc-option-active{background:var(--cream)}
.mc-option[aria-selected="true"]{font-weight:600}

/* dialog */
.mc-dialog-backdrop{position:absolute;inset:0;z-index:20;background:rgba(26,23,20,.38);display:flex;align-items:center;justify-content:center;padding:20px}
.mc-dialog{width:min(440px,100%);background:var(--paper);border:1px solid var(--line);border-radius:12px;padding:24px;display:flex;flex-direction:column;gap:12px;box-shadow:0 20px 60px rgba(26,23,20,.2)}
.mc-dialog-title{font-family:var(--serif);font-size:22px;font-weight:500;line-height:1.25}
.mc-dialog-body{color:var(--ink-2);font-size:15px}
.mc-dialog-actions{display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;margin-top:8px}

/* history */
.mc-history{flex:1;overflow:auto;padding:40px 24px 120px}
.mc-history-inner{max-width:760px;margin:0 auto;display:flex;flex-direction:column;gap:24px}
.mc-timeline{list-style:none;margin:0;padding:0;display:flex;flex-direction:column}
.mc-event{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px 16px;padding:18px 0;border-top:1px solid var(--line)}
.mc-event-title{font-weight:600}
.mc-event-meta{font-size:13px;color:var(--muted)}
.mc-event-actions{grid-row:span 2;align-self:center;display:flex;gap:8px}
.mc-event-confirm{grid-column:1/-1}

/* login */
.mc-login{flex:1;overflow:auto;display:flex;align-items:center;justify-content:center;padding:32px 20px;background:var(--cream)}
.mc-login-card{width:min(440px,100%);background:var(--paper);border:1px solid var(--line);border-radius:12px;padding:40px 36px;display:flex;flex-direction:column;gap:20px;box-shadow:0 20px 60px rgba(26,23,20,.08)}
.mc-login-card h1{font-family:var(--serif);font-size:30px;line-height:1.15;font-weight:500}
.mc-password{position:relative}
.mc-password .mc-input{padding-right:84px}
.mc-password button{position:absolute;right:6px;top:50%;transform:translateY(-50%)}
.mc-footer-line{display:flex;justify-content:space-between;align-items:center;gap:12px;font-size:13px;color:var(--muted)}
.mc-powered{font-size:12px;color:var(--muted);text-decoration:none}
.mc-powered:hover{color:var(--ink);text-decoration:underline}
.mc-center{flex:1;display:flex;align-items:center;justify-content:center;padding:24px;text-align:center}
.mc-spinner{width:18px;height:18px;border-radius:99px;border:2px solid var(--line-2);border-top-color:var(--ink);animation:mc-spin .8s linear infinite;display:inline-block}
@keyframes mc-spin{to{transform:rotate(360deg)}}
/* record photos (gallery) */
.mc-gallery-note{max-width:62ch}
.mc-rh{margin-top:36px;padding-top:24px;border-top:1px solid var(--line);display:flex;flex-direction:column;gap:14px}
.mc-rh-title{font-size:18px;margin:0}
.mc-rh-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:12px}
.mc-rh-item{border:1px solid var(--line);border-radius:8px;padding:12px 14px;background:var(--white);display:flex;flex-direction:column;gap:8px;min-width:0}
.mc-rh-head{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px}
.mc-rh-op{font-weight:600}
.mc-rh-who{overflow-wrap:anywhere;min-width:0}
.mc-rh-when{margin-left:auto;font-size:13px}
.mc-badge-ai{height:auto;min-height:22px;padding:2px 9px;background:var(--accent-soft);color:var(--ink);font-weight:500;white-space:normal;text-align:left}
.mc-rh-batch,.mc-rh-media{margin:0;font-size:14px}
.mc-rh-table{width:100%;border-collapse:collapse;font-size:14px;table-layout:fixed}
.mc-rh-table th,.mc-rh-table td{text-align:left;vertical-align:top;padding:6px 8px;border-top:1px solid var(--line);overflow-wrap:anywhere}
.mc-rh-table thead th{border-top:0;color:var(--muted);font-weight:500;font-size:13px}
.mc-rh-table thead th:last-child:not(:nth-child(3)){width:170px}
.mc-rh-before{color:var(--ink-2)}
.mc-rh-use{text-align:right}
.mc-rh-more{align-self:flex-start}
@media (max-width:480px){
  .mc-rh-item{padding:10px 12px}
  .mc-rh-when{margin-left:0;width:100%}
  .mc-rh-table thead{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
  .mc-rh-table,.mc-rh-table tbody,.mc-rh-table tr,.mc-rh-table th,.mc-rh-table td{display:block;width:100%}
  .mc-rh-table tr{border-top:1px solid var(--line);padding:6px 0}
  .mc-rh-table th,.mc-rh-table td{border-top:0;padding:2px 0}
  .mc-rh-table td[data-label]::before{content:attr(data-label) ": ";color:var(--muted)}
  .mc-rh-use{text-align:left;padding-top:6px!important}
  .mc-rh-use .mc-btn{min-height:40px}
}
.mc-photos{display:grid;grid-template-columns:repeat(auto-fill,minmax(168px,1fr));gap:14px;margin:4px 0 0;padding:0;list-style:none}
.mc-photo{display:flex;flex-direction:column;gap:8px;padding:8px;border:1px solid var(--line);border-radius:8px;background:var(--white);transition:border-color .15s,box-shadow .15s,opacity .15s}
.mc-photo[draggable=true]{cursor:grab}
.mc-photo-dragging{opacity:.45}
.mc-photo-drop{border-color:var(--accent);box-shadow:0 0 0 2px var(--accent-soft)}
.mc-photo-frame{position:relative}
.mc-photo-img{width:100%;aspect-ratio:4/3;object-fit:cover;border-radius:5px;background:var(--cream);display:block}
.mc-photo-badge{position:absolute;left:6px;top:6px;padding:2px 8px;border-radius:999px;background:var(--ink);color:var(--white);font-size:12px;font-weight:600;letter-spacing:.02em}
.mc-photo-num{position:absolute;left:6px;top:6px;min-width:24px;height:24px;padding:0 6px;display:inline-flex;align-items:center;justify-content:center;border-radius:999px;background:rgba(255,253,249,.92);color:var(--ink);font-size:12px;font-weight:600}
.mc-photo-tools{display:flex;gap:6px;align-items:center}
.mc-photo-tools .mc-push{margin-left:auto}
.mc-photo-btn{display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;border-radius:6px;border:1px solid var(--line-2);background:var(--white);cursor:pointer;font-size:16px;line-height:1;flex:none}
.mc-photo-btn:hover{border-color:var(--ink-2)}
.mc-photo-btn:disabled{opacity:.35;cursor:not-allowed}
.mc-photo-btn-danger{color:var(--danger)}
.mc-photo-btn-danger:hover{border-color:var(--danger);background:var(--danger-bg)}
.mc-photo-alt{display:flex;flex-direction:column;gap:4px}
.mc-input.mc-alt-input{min-height:40px;padding:7px 10px;font-size:15px;width:100%}
.mc-photo-alt-row{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:32px}
.mc-upload-queue{display:flex;flex-direction:column;gap:6px;margin:8px 0 0;padding:0;list-style:none}
.mc-upload{display:flex;align-items:center;gap:10px;padding:6px 8px;border:1px solid var(--line);border-radius:6px;background:var(--white);font-size:14px}
.mc-upload-error{border-color:var(--danger);background:var(--danger-bg)}
.mc-upload-thumb{width:40px;height:40px;object-fit:cover;border-radius:4px;background:var(--cream);flex:none}
.mc-upload-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mc-upload-stage{flex:none;max-width:55%;color:var(--ink-2)}
.mc-dropzone{display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin-top:12px;padding:16px;border:2px dashed var(--line-2);border-radius:8px;background:var(--paper)}
.mc-dropzone-over{border-color:var(--accent);background:var(--accent-soft)}
@media (max-width:480px){
  .mc-photos{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
  .mc-photo{padding:6px}
  .mc-upload{flex-wrap:wrap;row-gap:4px}
  .mc-upload-name{flex:1 1 calc(100% - 60px)}
  .mc-upload-stage{max-width:none;flex:1 1 auto;padding-left:50px}
}
@media (prefers-reduced-motion:reduce){.mc-root *{animation-duration:0s!important;transition:none!important}}

/* phones and small tablets */
@media (max-width:820px){
  .mc-header{flex-wrap:wrap;gap:10px 12px;padding:10px 14px}
  .mc-brand-name{font-size:18px;max-width:46vw}
  .mc-brand-sub{display:none}
  .mc-tabs{order:3;width:100%;margin:0;justify-content:space-between;border-top:1px solid var(--line);padding-top:6px}
  .mc-tab{flex:1;padding:10px 4px;font-size:14px}
  .mc-pending,.mc-discard{display:none}
  .mc-actions{flex-wrap:nowrap}
  .mc-visual{grid-template-columns:minmax(0,1fr)}
  .mc-toolbar{padding:8px 10px}
  .mc-toolbar .mc-device{display:none}
  .mc-frame-wrap{padding:0}
  .mc-frame{border-radius:0;border-left:0;border-right:0;box-shadow:none}
  .mc-frame-phone{max-width:none}
  .mc-panel{position:fixed;left:0;right:0;bottom:0;max-height:78vh;border-left:0;border-top:1px solid var(--line);border-radius:16px 16px 0 0;box-shadow:0 -12px 40px rgba(26,23,20,.16);padding:12px 18px calc(24px + env(safe-area-inset-bottom));transform:translateY(105%);transition:transform .25s ease;z-index:4}
  .mc-panel-open{transform:none}
  .mc-sheet-handle{display:block;width:40px;height:4px;border-radius:99px;background:var(--line-2);margin:0 auto 4px;flex:none}
  .mc-hint{display:block;pointer-events:none;position:fixed;left:12px;right:12px;bottom:calc(12px + env(safe-area-inset-bottom));background:var(--ink);color:var(--cream);border-radius:10px;padding:12px 14px;font-size:14px;z-index:3;box-shadow:0 8px 30px rgba(0,0,0,.18)}
  .mc-forms{grid-template-columns:minmax(0,1fr)}
  .mc-forms .mc-nav{border-right:0;padding:16px 14px}
  .mc-forms-detail .mc-nav{display:none}
  .mc-forms-list .mc-content{display:none}
  .mc-content{padding:20px 16px 120px}
  .mc-page-title{font-size:26px}
  .mc-cols{grid-template-columns:minmax(0,1fr)}
  .mc-history{padding:20px 16px 120px}
  .mc-event{grid-template-columns:minmax(0,1fr)}
  .mc-event-actions{grid-row:auto}
  .mc-login-card{padding:28px 22px}
  .mc-toast-zone{top:calc(10px + env(safe-area-inset-top));bottom:auto}
  .mc-embedded .mc-panel,.mc-embedded .mc-hint{position:absolute}
  .mc-phone-only{display:inline-flex}
  .mc-records-inner{gap:18px}
  .mc-filters{flex-direction:column;gap:14px}
  .mc-filter,.mc-search{width:100%;max-width:none}
  .mc-input-small,.mc-select.mc-input-small{max-width:none;width:100%}
  .mc-filter-range .mc-input-small{width:0;flex:1}
  .mc-table td{max-width:200px}
  .mc-bulkbar{position:static;flex-direction:column;align-items:stretch;padding:10px 12px}
  .mc-bulkbar-actions{justify-content:flex-start}
  .mc-bulkbar .mc-btn-small{min-height:40px;flex:1 1 auto}
  .mc-bulkfield{width:100%}
  .mc-bulkfield .mc-select.mc-input-small{flex:1;max-width:none;min-height:40px}
  .mc-bulkbar .mc-push{margin-left:0}
  .mc-form-actions .mc-push{margin-left:0}
  .mc-dialog-actions .mc-btn{flex:1}
}
`;
