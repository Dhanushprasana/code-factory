import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';

export interface MultiSelectOption {
  value: string;
  label: string;
  sublabel?: string;
}

interface MultiSelectDropdownProps {
  label: string;
  options: MultiSelectOption[];
  selectedValues: string[];
  onChange: (nextValues: string[]) => void;
  allOptionLabel: string;
  allMatchValues?: string[];
  placeholder?: string;
  pluralNoun?: string;
  disabled?: boolean;
}

export function MultiSelectDropdown({
  label,
  options,
  selectedValues,
  onChange,
  allOptionLabel,
  allMatchValues,
  placeholder = 'Select…',
  pluralNoun = 'items',
  disabled = false,
}: MultiSelectDropdownProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const selectAllRef = useRef<HTMLInputElement | null>(null);
  const labelId = useId();

  const effectiveAllValues = useMemo(
    () => allMatchValues ?? options.map(o => o.value),
    [allMatchValues, options],
  );

  const selectedSet = useMemo(() => new Set(selectedValues), [selectedValues]);

  const isAllSelected =
    effectiveAllValues.length > 0 &&
    selectedValues.length === effectiveAllValues.length &&
    effectiveAllValues.every(v => selectedSet.has(v));

  const isPartiallySelected =
    !isAllSelected &&
    effectiveAllValues.some(v => selectedSet.has(v));

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = isPartiallySelected;
    }
  }, [isPartiallySelected, open]);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const triggerText = useMemo(() => {
    if (selectedValues.length === 0) return placeholder;
    if (isAllSelected) return allOptionLabel;
    if (selectedValues.length === 1) {
      const match = options.find(o => o.value === selectedValues[0]);
      return match ? match.label : selectedValues[0];
    }
    return `${selectedValues.length} ${pluralNoun} selected`;
  }, [selectedValues, isAllSelected, allOptionLabel, options, placeholder, pluralNoun]);

  const toggleAll = () => {
    if (isAllSelected) {
      onChange([]);
    } else {
      onChange([...effectiveAllValues]);
    }
  };

  const toggleOption = (value: string) => {
    if (selectedSet.has(value)) {
      onChange(selectedValues.filter(v => v !== value));
    } else {
      const next = new Set(selectedValues);
      next.add(value);
      onChange(options.map(o => o.value).filter(v => next.has(v)));
    }
  };

  return (
    <div className="multi-select-field" ref={containerRef}>
      <span className="multi-select-label" id={labelId}>
        {label}
      </span>
      <button
        type="button"
        className={`multi-select-trigger${open ? ' open' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-labelledby={labelId}
        disabled={disabled}
        onClick={() => setOpen(prev => !prev)}
      >
        <span className={`multi-select-value${selectedValues.length === 0 ? ' placeholder' : ''}`}>
          {triggerText}
        </span>
        <ChevronDown size={15} className="multi-select-chevron" />
      </button>

      {open && (
        <div className="multi-select-menu" role="listbox" aria-multiselectable="true" aria-labelledby={labelId}>
          {options.length === 0 ? (
            <div className="multi-select-empty">No options available</div>
          ) : (
            <>
              <label className="multi-select-option multi-select-all">
                <input
                  ref={selectAllRef}
                  type="checkbox"
                  checked={isAllSelected}
                  disabled={effectiveAllValues.length === 0}
                  onChange={toggleAll}
                />
                <span>{allOptionLabel}</span>
              </label>
              <div className="multi-select-divider" />
              <div className="multi-select-options">
                {options.map(option => {
                  const checked = selectedSet.has(option.value);
                  return (
                    <label key={option.value} className={`multi-select-option${checked ? ' checked' : ''}`}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleOption(option.value)}
                      />
                      <span className="multi-select-option-text">
                        <span>{option.label}</span>
                        {option.sublabel && <small>{option.sublabel}</small>}
                      </span>
                    </label>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
