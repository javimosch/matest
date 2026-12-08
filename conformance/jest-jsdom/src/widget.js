const root = document.createElement('div');
root.id = 'widget';
document.body.appendChild(root);
exports.render = (items) => { root.innerHTML = items.map((i) => `<li class="item">${i}</li>`).join(''); return root.querySelectorAll('.item').length; };
exports.later = (cb) => setTimeout(() => { root.dataset.done = 'yes'; cb(); }, 500);
