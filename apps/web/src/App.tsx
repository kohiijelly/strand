// App.tsx — top-level layout.
//
// Strand became a "pure live-coding instrument" in this iteration:
//   - The editor is the dominant surface (75% width, always present).
//   - The right 25% is a Visuals sidebar containing a Platter per loaded deck.
//   - All transport / crossfader / sync controls live in a minimal bottom bar.
//   - No per-stem sliders or per-deck Transport components anywhere — every
//     volume change happens via DSL code or the live keyboard controller.

import { BottomBar } from './components/BottomBar';
import { CodeConsole } from './components/CodePanel/Console';
import { CodeEditor } from './components/CodePanel/Editor';
import { ExportButton } from './components/ExportButton';
import { VerbReference } from './components/Reference/VerbReference';
import { ResumePrompt } from './components/ResumePrompt';
import { ProcessingScreen } from './components/UrlBar/ProcessingScreen';
import { UrlInput } from './components/UrlBar/UrlInput';
import { VisualsSidebar } from './components/Visuals/VisualsSidebar';
import { useAppStore } from './state/store';

export default function App() {
  const loadingA = useAppStore((s) => s.loading.a);
  const loadingB = useAppStore((s) => s.loading.b);

  const aLoading =
    loadingA.kind === 'submitting' ||
    loadingA.kind === 'processing' ||
    loadingA.kind === 'loading-audio';
  const bLoading =
    loadingB.kind === 'submitting' ||
    loadingB.kind === 'processing' ||
    loadingB.kind === 'loading-audio';

  return (
    <div className="app">
      <header className="app__header">
        <div className="app__brand-block">
          <h1 className="app__brand">
            strand<span className="caret-blink" aria-hidden>█</span>
          </h1>
          <span className="app__sub">&gt; a single thread of audio</span>
        </div>
        <ExportButton />
      </header>

      <div className="app__topbar">
        <ResumePrompt />
        <UrlInput />
        {(aLoading || bLoading) && (
          <div className="processing-stack">
            {aLoading && <ProcessingScreen deck="a" />}
            {bLoading && <ProcessingScreen deck="b" />}
          </div>
        )}
      </div>

      <main className="workspace">
        <section className="workspace__editor">
          <header className="workspace__editor-head">live code</header>
          <div className="workspace__editor-body">
            <CodeEditor />
          </div>
          <div className="workspace__editor-foot">
            <CodeConsole />
            <VerbReference />
          </div>
        </section>

        <VisualsSidebar />
      </main>

      <BottomBar />
    </div>
  );
}
