const radius = 10;
let area = Math.PI * Math.pow(radius, 2);

class Shape {
  constructor(name) {
    this.name = name;
  }

  describe() {
    return this.name;
  }
}

class Circle extends Shape {
  constructor(radius) {
    super("circle");
    this.radius = radius;
  }

  area() {
    return Math.PI * Math.pow(this.radius, 2);
  }
}

const circle = new Circle(radius);
say(circle.describe());
say(circle.area());
say(area);

for (let i = 0; i < 5; i++) {
  if (i === 3) break;
  say(Math.sin(i * Math.PI / 2));
}
