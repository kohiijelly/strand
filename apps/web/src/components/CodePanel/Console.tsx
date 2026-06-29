// Console.tsx — the strip below the editor.
//
// Shows the most recent evaluation status: error messages in red, "evaluated"
// confirmations in dim, and stays empty before the first save. Earlier
// messages scroll off so the strip stays one or two lines tall.

import type { ConsoleMessage } from '../../state/store';
import { useAppStore } from '../../state/store';

const TAG_LABEL: Record<ConsoleMessage['kind'], string> = {
  success: '[OK]',
  info: '[INFO]',
  error: '[ERR]',
};

export function CodeConsole() {
  const messages = useAppStore((s) => s.consoleMessages);

  if (messages.length === 0) return null;

  return (
    <div className="console" role="log" aria-live="polite">
      {messages.slice(-3).map((m, i) => (
        <div
          key={`${m.timestamp}-${i}`}
          className={`console__line console__line--${m.kind}`}
        >
          <span className="console__time">{formatTime(m.timestamp)}</span>
          <span className="console__tag">{TAG_LABEL[m.kind]}</span>
          <span className="console__text">{m.text}</span>
        </div>
      ))}
    </div>
  );
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  return d
    .toTimeString()
    .slice(0, 8); // HH:MM:SS in local TZ
}
