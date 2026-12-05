import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';

export interface MultiSelectOption {
  value: string;
  label: string;
  sublabel?: string;
  group?: string;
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

  const hasGroups = useMemo(() => options.some(o => Boolean(o.group)), [options]);

  const groupedOptions = useMemo(() => {
    if (!hasGroups) return [];
    const groups = new Map<string, MultiSelectOption[]>();
    for (const option of options) {
      const groupName = option.group?.trim() || 'Unassigned';
      const existing = groups.get(groupName);
      if (existing) {
        existing.push(option);
      } else {
        groups.set(groupName, [option]);
      }
    }
    return Array.from(groups.entries())
      .sort(([a], [b]) => {
        if (a === 'Unassigned') return 1;
        if (b === 'Unassigned') return -1;
        return a.localeCompare(b);
      })
      .map(([group, groupItems]) => ({ group, options: groupItems }));
  }, [hasGroups, options]);

  const toggleGroup = (groupItems: MultiSelectOption[]) => {
    const groupValues = new Set(groupItems.map(o => o.value));
    const allGroupSelected = groupItems.length > 0 && groupItems.every(o => selectedSet.has(o.value));
    if (allGroupSelected) {
      onChange(selectedValues.filter(v => !groupValues.has(v)));
    } else {
      const next = new Set(selectedValues);
      for (const value of groupValues) {
        next.add(value);
      }
      onChange(options.map(o => o.value).filter(v => next.has(v)));
    }
  };

  const renderOption = (option: MultiSelectOption, grouped = false) => {
    const checked = selectedSet.has(option.value);
    return (
      <label
        key={option.value}
        className={`multi-select-option${checked ? ' checked' : ''}${grouped ? ' grouped' : ''}`}
      >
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
                {hasGroups
                  ? groupedOptions.map(({ group, options: groupItems }) => {
                      const isGroupAllSelected =
                        groupItems.length > 0 && groupItems.every(o => selectedSet.has(o.value));
                      const isGroupPartiallySelected =
                        !isGroupAllSelected && groupItems.some(o => selectedSet.has(o.value));
                      return (
                        <div key={group} className="multi-select-group" role="group" aria-label={group}>
                          <label className="multi-select-option multi-select-group-header">
                            <input
                              ref={el => {
                                if (el) {
                                  el.indeterminate = isGroupPartiallySelected;
                                }
                              }}
                              type="checkbox"
                              checked={isGroupAllSelected}
                              onChange={() => toggleGroup(groupItems)}
                            />
                            <span className="multi-select-group-title">{group}</span>
                            <span className="multi-select-group-count">({groupItems.length})</span>
                          </label>
                          {groupItems.map(option => renderOption(option, true))}
                        </div>
                      );
                    })
                  : options.map(option => renderOption(option))}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
