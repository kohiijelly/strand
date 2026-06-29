// Editor.tsx — Monaco editor with Ctrl+S evaluation.
//
// Notes on the binding:
//   - Both Ctrl+S (Windows/Linux) and Cmd+S (macOS) map to the same Monaco
//     KeyMod, so the one binding covers all platforms.
//   - We capture the editor's `getValue()` at the moment of save rather than
//     reading React state, because state may not have flushed yet for the
//     most recent keystroke.
//   - The page-level keydown handler suppresses the browser's "save page"
//     dialog even when focus is outside the editor — the user might Ctrl+S
//     from a slider.

import Editor, { type OnMount } from '@monaco-editor/react';
import { useCallback, useEffect, useRef } from 'react';

import { useAppStore } from '../../state/store';

const STARTER_CODE = `// Ctrl+S (Cmd+S) to apply.
// single-deck stems: vocals, drums, bass, other  (== a.vocals etc.)
//
//   .gain(0..1) / .mute()        // volume — also moves the slider
//   .lowpass(hz) / .highpass(hz) // filters
//   .reverb(0..1)                // wet amount
//   .delay(beats, feedback?)     // tempo-synced delay
//   .bitcrush(1..16)             // bit-depth reduction
//
// two-deck (load a track into deck B first):
//   b.sync(a)                    // match B's BPM to A
//   mix(a.drums, a.bass, b.vocals, b.other)
//   transition(a, b, 16).at(2, { swap: 'drums' }).at(6, { swap: 'bass' })
//   autoMix(a, b)                // 16-bar staggered handoff
//
// example: drums.lowpass(1200).bitcrush(8)
`;

export function CodeEditor() {
  const code = useAppStore((s) => s.code);
  const setCode = useAppStore((s) => s.setCode);
  const evaluateCode = useAppStore((s) => s.evaluateCode);
  const deckLoaded = useAppStore((s) => s.decks.a !== null || s.decks.b !== null);

  // Latest closures, kept stable for the Monaco command handler. Monaco's
  // command registry captures the handler once at mount, so calling
  // evaluateCode through a ref avoids re-registering whenever it changes.
  const handlerRef = useRef<() => void>(() => {});
  handlerRef.current = () => {
    evaluateCode();
  };

  const onMount: OnMount = useCallback((editor, monaco) => {
    // Custom phosphor theme — matches the rest of the green-tech chrome so
    // the editor doesn't feel grafted in from VS Code.
    monaco.editor.defineTheme('strand-phosphor', {
      base: 'vs-dark',
      inherit: true,
      rules: [
        { token: '', foreground: 'b9f5c1', background: '050805' },
        { token: 'comment', foreground: '4f7d57', fontStyle: 'italic' },
        { token: 'keyword', foreground: '52ff80' },
        { token: 'string', foreground: 'c5ff8a' },
        // Numbers borrow the deck-B identity colour (electric cyan) so the
        // editor has a coherent secondary accent rather than a stray hue.
        { token: 'number', foreground: '08f7fe' },
        { token: 'identifier', foreground: 'b9f5c1' },
        { token: 'delimiter', foreground: '4f7d57' },
        { token: 'operator', foreground: '6cff7a' },
        { token: 'type', foreground: '39ff14' },
        { token: 'function', foreground: '39ff14' },
        { token: 'regexp', foreground: 'c5ff8a' },
      ],
      colors: {
        'editor.background': '#050805',
        'editor.foreground': '#b9f5c1',
        'editor.lineHighlightBackground': '#0a0f0a',
        'editor.lineHighlightBorder': '#0a0f0a',
        'editorLineNumber.foreground': '#2b4a32',
        'editorLineNumber.activeForeground': '#39ff14',
        'editorCursor.foreground': '#39ff14',
        'editor.selectionBackground': '#1a3a22',
        'editor.inactiveSelectionBackground': '#121a13',
        'editor.selectionHighlightBackground': '#1a3a2266',
        'editorIndentGuide.background': '#0e1410',
        'editorIndentGuide.activeBackground': '#1a3a22',
        'editorWhitespace.foreground': '#1a3a22',
        'editorWidget.background': '#0a0f0a',
        'editorWidget.border': '#1a3a22',
        'editorHoverWidget.background': '#121a13',
        'editorHoverWidget.border': '#2f7a44',
        'editorSuggestWidget.background': '#0a0f0a',
        'editorSuggestWidget.border': '#1a3a22',
        'editorSuggestWidget.foreground': '#b9f5c1',
        'editorSuggestWidget.selectedBackground': '#1a3a22',
        'editorSuggestWidget.highlightForeground': '#39ff14',
        'editorBracketMatch.background': '#1a3a22',
        'editorBracketMatch.border': '#39ff14',
        'scrollbarSlider.background': '#1a3a22aa',
        'scrollbarSlider.hoverBackground': '#2f7a44aa',
        'scrollbarSlider.activeBackground': '#39ff1466',
      },
    });
    monaco.editor.setTheme('strand-phosphor');

    // Cmd+S on macOS, Ctrl+S elsewhere — Monaco's KeyMod.CtrlCmd does both.
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      handlerRef.current();
    });
    // Initial seed — let the user see a hint without erasing their saved code
    // on next mount. We only set the value if the store currently has nothing.
    if (!editor.getValue() && code === '') {
      editor.setValue(STARTER_CODE);
      // Also push the starter into the store so it survives a re-render.
      setCode(STARTER_CODE);
    }
  }, [code, setCode]);

  // Browser-level guard: kill the OS "save page" dialog so Ctrl+S means
  // "evaluate" everywhere on the page, not just inside the editor.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === 's' || e.key === 'S')) {
        e.preventDefault();
        handlerRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="editor">
      <Editor
        height="100%"
        language="javascript"
        theme="strand-phosphor"
        value={code}
        onChange={(v) => setCode(v ?? '')}
        onMount={onMount}
        options={{
          fontFamily: "'JetBrains Mono', 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
          fontLigatures: true,
          fontSize: 13,
          minimap: { enabled: false },
          lineNumbers: 'on',
          scrollBeyondLastLine: false,
          tabSize: 2,
          wordWrap: 'on',
          padding: { top: 10, bottom: 10 },
          // The user can use Cmd/Ctrl+, anyway — turning these off keeps the
          // chrome minimal for what's effectively a 20-line scratchpad.
          folding: false,
          glyphMargin: false,
          lineDecorationsWidth: 8,
          scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
        }}
      />
      <div className="editor__hint">
        {deckLoaded
          ? 'ctrl+s / cmd+s :: apply'
          : 'load a track first, then type a chain like drums.lowpass(800)'}
      </div>
    </div>
  );
}
