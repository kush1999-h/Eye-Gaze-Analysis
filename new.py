import urllib.request
import sys
from html.parser import HTMLParser

sys.stdout.reconfigure(encoding='utf-8')

class TableParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.in_table = False
        self.in_cell = False
        self.cells = []
        self.current_row = []
        self.current_cell = ""
        
    def handle_starttag(self, tag, attrs):
        if tag == 'table':
            self.in_table = True
        elif tag == 'tr' and self.in_table:
            self.current_row = []
        elif tag in ('td', 'th') and self.in_table:
            self.in_cell = True
            self.current_cell = ""
            
    def handle_endtag(self, tag):
        if tag == 'table':
            self.in_table = False
        elif tag == 'tr' and self.in_table:
            if self.current_row:
                self.cells.append(self.current_row)
        elif tag in ('td', 'th') and self.in_table:
            self.in_cell = False
            self.current_row.append(self.current_cell.strip())
            
    def handle_data(self, data):
        if self.in_cell:
            self.current_cell += data

def decode_secret_message(url):
    with urllib.request.urlopen(url) as response:
        html = response.read().decode('utf-8')
    
    parser = TableParser()
    parser.feed(html)
    
    rows = parser.cells
    data = []
    for row in rows[1:]:  # Skip header row
        if len(row) >= 3:
            try:
                x = int(row[0])
                char = row[1]
                y = int(row[2])
                data.append((x, char, y))
            except ValueError:
                continue
    
    max_x = max(d[0] for d in data)
    max_y = max(d[2] for d in data)
    
    grid = [[' '] * (max_x + 1) for _ in range(max_y + 1)]
    
    for x, char, y in data:
        grid[y][x] = char
    
    for row in grid:
        print(''.join(row))

decode_secret_message("https://docs.google.com/document/d/e/2PACX-1vSvM5gDlNvt7npYHhp_XfsJvuntUhq184By5xO_pA4b_gCWeXb6dM6ZxwN8rE6S4ghUsCj2VKR21oEP/pub")
