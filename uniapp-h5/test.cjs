const fs = require('fs');

const log = `
      if (matchedSpans.length > 0) {
        let minL = Infinity, minT = Infinity, maxR = -Infinity, maxB = -Infinity;
        matchedSpans.forEach(span => {
          const wrapperRect = wrapper.getBoundingClientRect();
          const spanRect = span.getBoundingClientRect();
          
          const sl = spanRect.left - wrapperRect.left;
`;

fs.writeFileSync('test.log', log);
