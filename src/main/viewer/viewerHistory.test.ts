import { describe, expect, it } from 'vitest'
import { indexInHistory, parseHistory, recordHistory, removeFromHistory } from './viewerHistory'

describe('viewerHistory', () => {
  it('appends new files and moves existing files to the end', () => {
    let list: string[] = []
    list = recordHistory(list, 'a.png')
    list = recordHistory(list, 'b.png')
    list = recordHistory(list, 'c.png')
    expect(list).toEqual(['a.png', 'b.png', 'c.png'])

    list = recordHistory(list, 'a.png')
    expect(list).toEqual(['b.png', 'c.png', 'a.png'])
  })

  it('removes files and finds indices', () => {
    const list = ['docs/a.md', 'img/1.png', 'img/2.png']
    expect(indexInHistory(list, 'img/1.png')).toBe(1)
    expect(indexInHistory(list, 'missing.png')).toBe(-1)
    expect(indexInHistory(list, null)).toBe(-1)
    expect(removeFromHistory(list, 'img/1.png')).toEqual(['docs/a.md', 'img/2.png'])
  })

  it('parses JSON safely and deduplicates keeping latest occurrence', () => {
    expect(parseHistory('["a.png","b.png","a.png","",123]')).toEqual(['b.png', 'a.png'])
    expect(parseHistory('not json')).toEqual([])
    expect(parseHistory('{}')).toEqual([])
  })
})
