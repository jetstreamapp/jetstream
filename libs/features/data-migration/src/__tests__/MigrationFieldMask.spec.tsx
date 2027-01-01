import { getMaskProblem } from '@jetstream/data-migration-engine';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { MigrationFieldMask } from '../MigrationFieldMask';

it('says why a fixed value cannot be used, and does not save it', () => {
  const onSave = vi.fn();
  render(
    <MigrationFieldMask
      id="mask"
      label="Email"
      mask={{ field: 'Email', kind: 'constant', value: '' }}
      kinds={['constant']}
      disabled={false}
      getProblem={(rule) => getMaskProblem({ field: 'Email', ...rule }, { name: 'Email', type: 'email' })}
      onSave={onSave}
      onClose={vi.fn()}
    />,
  );
  const input = screen.getByLabelText('Fixed value for Email');
  const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
  expect(save.disabled).toBe(true);
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.change(input, { target: { value: 'hello' } });
  expect(screen.getByRole('alert').textContent).toContain('not an email address');
  expect(save.disabled).toBe(true);
  fireEvent.change(input, { target: { value: 'nobody@example.invalid' } });
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(save);
  expect(onSave).toHaveBeenCalledWith({ kind: 'constant', value: 'nobody@example.invalid' });
});
