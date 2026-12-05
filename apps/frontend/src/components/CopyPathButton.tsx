import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';

type CopyPathButtonProps = {
  value: string;
  label?: string;
  className?: string;
};

/** Button that copies a file path to the clipboard with brief visual confirmation. */
export function CopyPathButton({ value, label = 'Copy path', className = '' }: CopyPathButtonProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    setCopied(false);
  }, [value]);

  useEffect(() => () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
  }, []);

  const handleCopy = async () => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1800);
    } catch {
      setCopied(false);
    }
  };

  return (
    <button
      type="button"
      className={`copy-path-button ${copied ? 'copied' : ''} ${className}`.trim()}
      onClick={handleCopy}
      title={copied ? 'Copied!' : label}
      aria-label={copied ? 'Copied path' : label}
    >
      {copied ? <Check size={13} /> : <Copy size={13} />}
      <span>{copied ? 'Copied' : 'Copy'}</span>
    </button>
  );
}

/** Displays a file or folder path alongside a copy-to-clipboard button. */
export function FileDetailPath({ path }: { path: string }) {
  return (
    <div className="file-detail-path-row">
      <code className="file-detail-path">{path}</code>
      <CopyPathButton value={path} />
    </div>
  );
}
