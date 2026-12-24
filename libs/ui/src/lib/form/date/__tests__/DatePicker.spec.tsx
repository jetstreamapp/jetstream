import { axeScan } from '@jetstream/test-utils';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatePicker, DatePickerProps } from '../DatePicker';

function openCalendar() {
  render(<DatePicker id="close-date" label="Close Date" initialSelectedDate={new Date(2026, 8, 18)} onChange={vi.fn()} />);
  const trigger = screen.getByRole('button', { name: 'Select a date for Close Date' });
  fireEvent.click(trigger);
  return { trigger, calendar: screen.getByRole('dialog') };
}

function getFocusableControls(calendar: HTMLElement) {
  return Array.from(calendar.querySelectorAll<HTMLElement>('button:not(:disabled), select:not(:disabled), [tabindex="0"]'));
}

describe('DatePicker', () => {
  it('should have no axe violations with the calendar open', async () => {
    const { calendar } = openCalendar();

    const results = await axeScan(calendar);

    expect(results.violations).toEqual([]);
  });

  // The calendar is not modal: someone who opened it and decided against picking a date tabs on, as they
  // always could. Wrapping instead left Escape as the only way out.
  it('closes the calendar and hands Tab on from the trigger when Tab leaves the last control', () => {
    const { trigger, calendar } = openCalendar();
    const lastControl = getFocusableControls(calendar).at(-1) as HTMLElement;
    lastControl.focus();

    const wasNotPrevented = fireEvent.keyDown(lastControl, { key: 'Tab' });

    // Not prevented: the browser's own Tab then moves on from the trigger
    expect(wasNotPrevented).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('closes the calendar when Shift+Tab leaves the first control', () => {
    const { trigger, calendar } = openCalendar();
    const firstControl = getFocusableControls(calendar)[0];
    firstControl.focus();

    fireEvent.keyDown(firstControl, { key: 'Tab', shiftKey: true });

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('keeps Tab inside the calendar between its controls', () => {
    const { calendar } = openCalendar();
    const firstControl = getFocusableControls(calendar)[0];
    firstControl.focus();

    fireEvent.keyDown(firstControl, { key: 'Tab' });

    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  test('accepts a complete date typed into an empty input with the onBlur trigger', () => {
    const onChange = vi.fn();
    render(<DatePicker label="Start Date" trigger="onBlur" onChange={onChange} />);
    const input = screen.getByRole('textbox');

    fireEvent.change(input, { target: { value: '2024' } });
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '2024-05-11' } });
    fireEvent.blur(input);
    expect(onChange).toHaveBeenLastCalledWith(new Date(2024, 4, 11));
  });
});

describe('DatePicker text input', () => {
  function renderInput(props?: Partial<DatePickerProps>) {
    const onChange = vi.fn();
    render(<DatePicker id="close-date" label="Close Date" onChange={onChange} {...props} />);
    return { onChange, input: screen.getByRole('textbox', { name: 'Close Date' }) as HTMLInputElement };
  }

  /** Appends to whatever the input shows, so text rewritten by the component affects later keystrokes */
  function typeText(input: HTMLInputElement, text: string) {
    for (const character of text) {
      fireEvent.change(input, { target: { value: `${input.value}${character}` } });
    }
  }

  it('waits for a complete date while typing', () => {
    const { onChange, input } = renderInput();

    typeText(input, '2024-05-1');
    expect(input.value).toBe('2024-05-1');
    expect(onChange).not.toHaveBeenCalled();

    typeText(input, '0');
    expect(input.value).toBe('2024-05-10');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(new Date(2024, 4, 10));
  });

  it('does not change the date while part of it is removed', () => {
    const { onChange, input } = renderInput({ initialSelectedDate: new Date(2024, 4, 10) });

    fireEvent.change(input, { target: { value: '2024-05' } });

    expect(input.value).toBe('2024-05');
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each(['20240510', '2024-05-10T00:00:00'])('accepts %s when pasted', (value) => {
    const { onChange, input } = renderInput();

    fireEvent.change(input, { target: { value } });

    expect(onChange).toHaveBeenCalledWith(new Date(2024, 4, 10));
    expect(input.value).toBe('2024-05-10');
  });

  it('emits null when the text is removed', () => {
    const { onChange, input } = renderInput({ initialSelectedDate: new Date(2024, 4, 10) });

    fireEvent.change(input, { target: { value: '' } });

    expect(onChange).toHaveBeenCalledWith(null);
  });

  it('commits a date typed into an empty picker on blur', () => {
    const { onChange, input } = renderInput({ trigger: 'onBlur' });

    typeText(input, '2024-05-10');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.blur(input);

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(new Date(2024, 4, 10));
  });

  it('ignores an incomplete date on blur', () => {
    const { onChange, input } = renderInput({ trigger: 'onBlur' });

    typeText(input, '20');
    fireEvent.blur(input);

    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('DatePicker calendar in February', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function getDaysInMonth(calendar: HTMLElement) {
    return calendar.querySelectorAll('td:not(.slds-day_adjacent-month)').length;
  }

  it('shows February of a non-leap year when today is the 31st of a month in a leap year', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2028, 2, 31) });
    render(<DatePicker label="Close Date" initialSelectedDate={new Date(2027, 1, 10)} onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Select a date for Close Date' }));

    expect(getDaysInMonth(screen.getByRole('dialog'))).toBe(28);
  });

  it('stays on February when changing the year from a selected leap day', () => {
    render(<DatePicker label="Close Date" initialSelectedDate={new Date(2024, 1, 29)} onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Select a date for Close Date' }));
    const calendar = screen.getByRole('dialog');

    fireEvent.change(within(calendar).getByRole('combobox'), { target: { value: '2025' } });

    expect(within(calendar).getByRole('heading').textContent).toBe('February');
    expect(getDaysInMonth(calendar)).toBe(28);
  });
});
