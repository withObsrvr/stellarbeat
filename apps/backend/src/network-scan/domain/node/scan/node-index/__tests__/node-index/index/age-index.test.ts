import { AgeIndex } from '../../../index/age-index';

afterEach(() => {
	jest.useRealTimers();
});

test('scores node age at month end', () => {
	jest.useFakeTimers().setSystemTime(new Date('2026-12-31T12:00:00'));

	expect(AgeIndex.get(new Date())).toEqual(0);
	expect(AgeIndex.get(new Date('2026-09-30T12:00:00'))).toEqual(2 / 6);
	expect(AgeIndex.get(new Date('2026-04-30T12:00:00'))).toEqual(1);
});
