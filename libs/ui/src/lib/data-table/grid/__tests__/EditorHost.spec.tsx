import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { useJetstreamTable } from '../core/useJetstreamTable';
import { EditorDate, EditorTextarea } from '../editors/CellEditors';
import { EditorHost } from '../editors/EditorHost';
import { ColumnWithFilter, DataTableEditorProps } from '../grid-types';

interface Row {
  _key: string;
  Id: string;
  Name: string;
}

const data: Row[] = [
  { _key: '1', Id: '001', Name: 'Charlie' },
  { _key: '2', Id: '002', Name: 'Alpha' },
];

/** Mirrors EditorText: a hookless editor, as columns have before field metadata resolves. */
function EditorNoHooks({ row, onRowChange }: DataTableEditorProps<Row>) {
  return (
    <input data-testid="editor-no-hooks" value={row.Name || ''} onChange={(event) => onRowChange({ ...row, Name: event.target.value })} />
  );
}

/** Mirrors EditorRecordLookup/editorDropdown: an editor with hook state. */
function EditorWithHooks({ row }: DataTableEditorProps<Row>) {
  const [initialValue] = useState(() => row.Name);
  return <div data-testid="editor-with-hooks">{initialValue}</div>;
}

function buildColumns(renderEditCell: ColumnWithFilter<Row>['renderEditCell']): ColumnWithFilter<Row>[] {
  return [
    { key: 'Id', name: 'Id' },
    { key: 'Name', name: 'Name', editable: true, renderEditCell },
  ];
}

/** Mirrors a multi-select picklist: Tab closes its list and commits through onClose, and the key still bubbles */
function EditorClosesOnTab({ row, onRowChange, onClose }: DataTableEditorProps<Row>) {
  return (
    <input
      data-testid="editor-closes-on-tab"
      value={row.Name || ''}
      onChange={(event) => onRowChange({ ...row, Name: event.target.value })}
      onKeyDown={(event) => {
        if (event.key === 'Tab') {
          onClose(true, true);
        }
      }}
    />
  );
}

/** Mirrors a focused multi-select picklist option: it handles Escape itself and stops the key from bubbling */
function EditorStopsEscape({ row, onRowChange }: DataTableEditorProps<Row>) {
  return (
    <input
      data-testid="editor-stops-escape"
      value={row.Name || ''}
      onChange={(event) => onRowChange({ ...row, Name: event.target.value })}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
        }
      }}
    />
  );
}

function Harness({
  columns,
  rows = data,
  getRootElement,
  onCommitRow = vi.fn(),
  onClose = vi.fn(),
}: {
  columns: ColumnWithFilter<Row>[];
  rows?: Row[];
  getRootElement: () => HTMLElement | null;
  onCommitRow?: () => void;
  onClose?: () => void;
}) {
  const { table } = useJetstreamTable<Row>({ data: rows, columns, getRowKey: (row) => row._key });
  return (
    <EditorHost
      editingCell={{ rowId: '1', columnId: 'Name' }}
      table={table}
      getRootElement={getRootElement}
      onCommitRow={onCommitRow}
      onClose={onClose}
    />
  );
}

/** EditorHost anchors to the live cell via `[data-row-id][data-col-id]`, so provide one. */
function createGridRoot(): HTMLElement {
  const root = document.createElement('div');
  const cell = document.createElement('div');
  cell.setAttribute('data-row-id', '1');
  cell.setAttribute('data-col-id', 'Name');
  root.appendChild(cell);
  document.body.appendChild(root);
  return root;
}

describe('EditorHost', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  test('an edit closed by the editor and by the same Tab press commits once', () => {
    const root = createGridRoot();
    const onCommitRow = vi.fn();
    const onClose = vi.fn();
    render(<Harness columns={buildColumns(EditorClosesOnTab)} getRootElement={() => root} onCommitRow={onCommitRow} onClose={onClose} />);
    const editor = screen.getByTestId('editor-closes-on-tab');

    fireEvent.change(editor, { target: { value: 'Drafted value' } });
    fireEvent.keyDown(editor, { key: 'Tab' });

    // A second commit of the same draft would push a second, empty undo step
    expect(onCommitRow).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('Escape from an editor control that stops the key still discards the draft', () => {
    const root = createGridRoot();
    const onCommitRow = vi.fn();
    const onClose = vi.fn();
    render(<Harness columns={buildColumns(EditorStopsEscape)} getRootElement={() => root} onCommitRow={onCommitRow} onClose={onClose} />);
    const editor = screen.getByTestId('editor-stops-escape');

    fireEvent.change(editor, { target: { value: 'Drafted value' } });
    fireEvent.keyDown(editor, { key: 'Escape' });

    expect(onCommitRow).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledWith(false, true);
  });

  test('swapping to a hook-bearing editor mid-edit remounts the editor instead of crashing (React #310 regression)', () => {
    const root = createGridRoot();
    const { rerender } = render(<Harness columns={buildColumns(EditorNoHooks)} getRootElement={() => root} />);

    // Draft an edit through the hookless editor, mirroring a user typing before metadata resolves.
    fireEvent.change(screen.getByTestId('editor-no-hooks'), { target: { value: 'Drafted value' } });

    // Field metadata resolving rebuilds columns, swapping in a hook-bearing editor mid-edit. When the
    // editor was invoked as a plain function its hooks lived on EditorHost's fiber, so this rerender
    // threw "Rendered more hooks than during the previous render" (React #310).
    rerender(<Harness columns={buildColumns(EditorWithHooks)} getRootElement={() => root} />);

    // The new editor mounted and received the in-progress draft (draft state lives on EditorHost).
    expect(screen.getByTestId('editor-with-hooks').textContent).toBe('Drafted value');
  });

  test('Shift+Enter in a multi-line editor adds a line break and Enter commits', () => {
    const root = createGridRoot();
    const onCommitRow = vi.fn();
    render(<Harness columns={buildColumns(EditorTextarea)} getRootElement={() => root} onCommitRow={onCommitRow} />);
    const editor = screen.getByRole('textbox');
    fireEvent.change(editor, { target: { value: 'line 1' } });

    // Not prevented: the browser then inserts the line break itself
    expect(fireEvent.keyDown(editor, { key: 'Enter', shiftKey: true })).toBe(true);
    expect(onCommitRow).not.toHaveBeenCalled();

    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(onCommitRow).toHaveBeenCalledTimes(1);
  });

  test.each(['Enter', 'Tab'])('commits a date typed into an empty cell with %s', (key) => {
    const root = createGridRoot();
    const onCommitRow = vi.fn();
    render(
      <Harness
        columns={buildColumns(EditorDate)}
        rows={[{ ...data[0], Name: '' }]}
        getRootElement={() => root}
        onCommitRow={onCommitRow}
      />,
    );
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '2024-05-11' } });

    fireEvent.keyDown(input, { key });

    expect(onCommitRow).toHaveBeenCalledTimes(1);
    expect(onCommitRow.mock.lastCall?.[0]).toMatchObject({ Name: '2024-05-11' });
  });

  test('commits null when the date is removed from the cell', () => {
    const root = createGridRoot();
    const onCommitRow = vi.fn();
    render(
      <Harness
        columns={buildColumns(EditorDate)}
        rows={[{ ...data[0], Name: '2024-05-10' }]}
        getRootElement={() => root}
        onCommitRow={onCommitRow}
      />,
    );
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '' } });

    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onCommitRow.mock.lastCall?.[0]).toMatchObject({ Name: null });
  });

  test('keeps the original date when the typed text is not a complete date', () => {
    const root = createGridRoot();
    const onCommitRow = vi.fn();
    render(
      <Harness
        columns={buildColumns(EditorDate)}
        rows={[{ ...data[0], Name: '2024-05-10' }]}
        getRootElement={() => root}
        onCommitRow={onCommitRow}
      />,
    );
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '2024-05-11' } });
    fireEvent.change(input, { target: { value: '2024' } });

    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onCommitRow.mock.lastCall?.[0]).toMatchObject({ Name: '2024-05-10' });
  });
});
