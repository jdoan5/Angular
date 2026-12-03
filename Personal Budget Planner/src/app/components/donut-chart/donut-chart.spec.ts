import { ComponentFixture, TestBed } from '@angular/core/testing';
import { DonutChart, DonutDatum } from './donut-chart';

async function render(
  data: DonutDatum[],
): Promise<{ fixture: ComponentFixture<DonutChart>; el: HTMLElement }> {
  const fixture = TestBed.createComponent(DonutChart);
  fixture.componentRef.setInput('data', data);
  fixture.componentRef.setInput('centerLabel', 'Spent');
  // Works with and without zone.js (zoneless fixtures auto-detect already).
  fixture.autoDetectChanges();
  await fixture.whenStable();
  return { fixture, el: fixture.nativeElement as HTMLElement };
}

describe('DonutChart', () => {
  it('hides the graphic from assistive tech, because the page legend is the text alternative', async () => {
    const { el } = await render([
      { label: 'Housing', value: 75, color: '#6366f1' },
      { label: 'Food', value: 25, color: '#f59e0b' },
    ]);
    const svg = el.querySelector('svg')!;
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.getAttribute('role')).toBeNull();
    expect(svg.getAttribute('aria-label')).toBeNull();
  });

  it("draws one slice per positive value, starting at 12 o'clock, with sizes that add up to the whole ring", async () => {
    const { el } = await render([
      { label: 'Housing', value: 75, color: '#6366f1' },
      { label: 'Empty', value: 0, color: '#000000' },
      { label: 'Food', value: 25, color: '#f59e0b' },
    ]);
    const slices = [...el.querySelectorAll('.donut-seg')];
    expect(slices.map((s) => s.getAttribute('stroke'))).toEqual(['#6366f1', '#f59e0b']);
    expect(slices.map((s) => s.getAttribute('stroke-dasharray'))).toEqual(['75 25', '25 75']);
    expect(slices.map((s) => s.getAttribute('stroke-dashoffset'))).toEqual(['25', '-50']);
    // Hover tooltips stay for mouse users.
    expect(slices.map((s) => s.querySelector('title')?.textContent)).toEqual([
      'Housing · 75%',
      'Food · 25%',
    ]);
  });

  it('shows the total in the centre', async () => {
    const { el } = await render([
      { label: 'Housing', value: 1450, color: '#6366f1' },
      { label: 'Food', value: 382.42, color: '#f59e0b' },
    ]);
    expect(el.querySelector('.donut-center-label')?.textContent?.trim()).toBe('Spent');
    expect(el.querySelector('.donut-center-value')?.textContent?.trim()).toBe('$1,832.42');
  });

  it('shows an empty ring and a dash when there is nothing to chart', async () => {
    const { el } = await render([]);
    expect(el.querySelector('.donut-empty svg')!.getAttribute('aria-hidden')).toBe('true');
    expect(el.querySelectorAll('.donut-seg').length).toBe(0);
    expect(el.querySelector('.donut-center-value')?.textContent?.trim()).toBe('—');
  });
});
